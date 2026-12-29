import { parseDeliveryCommand } from '../../src/shared/delivery';
import type { SolutionTarget } from '../../src/shared/solution';
import { REPAIR_RECIPE, REVIEW_RECIPE } from '../../src/shared/codeReview';
import { CODING_RECIPE, type CodingCommand } from '../../src/shared/coding';
import { TASK_RECIPE, type TaskPlanCommand } from '../../src/shared/taskPlan';
import assert from 'node:assert/strict';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { SessionId } from '../../src/shared/dsh-identity';
import { AgentModels } from '../../src/host/execution/models';
import {
  createScopedDelegationProvider,
  type DelegationSession,
} from '../../src/host/delegation/bridge';
import { Supervisor } from '../../src/host/execution/supervisor';
import { AgentRunner } from '../../src/host/execution/runner';
import { PromptSkills } from '../../src/host/execution/skills';
import { Solutions } from '../../src/host/solution';
import { SOLUTION_RECIPE, type SolutionCommand } from '../../src/shared/solution';
import { answer, delegationServices } from './delegation';
import type { workerTest } from './agentWorker';
import type { QueryStandards } from '../../src/host/ruleResolver';

export function fixture(
  native: Parameters<Parameters<typeof workerTest>[0]>[0],
  dir: string,
  query: QueryStandards,
  ruleDocuments: string[],
  work: (session: DelegationSession, prompt: string) => Promise<string>,
) {
  const f = delegationServices('w', dir);
  const config = {
    delegationProvider: 'codex',
    promptExecutions: {
      review: { mode: 'delegation', provider: 'codex' },
      coding: { mode: 'delegation', provider: 'codex' },
    },
  } as const;
  const recipe = new Solutions({
    config,
    skills: new PromptSkills(),
    query,
    request: (input, signal) => native.request(input, signal),
    jobs: (input, signal) => native.agentJobs(input, signal),
  });
  let serial = 0;
  const backend = createScopedDelegationProvider(
    'codex',
    async (
      req,
      session,
    ): Promise<{ id: SessionId; result: Promise<typeof answer>; dispose: () => Promise<void> }> => {
      assert.ok(session);
      const block = req.prompt[0];
      assert.ok(
        block && typeof block === 'object' && 'text' in block && typeof block.text === 'string',
      );
      return {
        id: brandString<SessionId>('external-' + ++serial),
        result: work(session, block.text).then((text) => ({
          ...answer,
          output: [{ type: 'text', text }],
        })),
        async dispose() {},
      };
    },
  );
  f.providers.set('codex', backend);
  f.ctx.subagents.startActivation = async (spec) => {
    const { id, ...child } = await backend.start(spec);
    return { ...child, childId: id };
  };
  // Standards discovery uses a native DSH call even when coding uses a delegated provider.
  class TestHost extends Supervisor {
    override async runOnce(
      ...args: Parameters<Supervisor['runOnce']>
    ): ReturnType<Supervisor['runOnce']> {
      const [, call, { signal }] = args;
      if (!call.label.includes('发现候选')) return super.runOnce(...args);
      const [reader] = call.readers ?? [];
      assert.ok(reader);
      const docs = await reader.read(
        [...ruleDocuments, 'viking://resources/development-standards/source-map.json'],
        signal,
      );
      assert.match(docs, /Original need/);
      assert.match(docs, /DES:L\d+ x{32}/);
      return {
        cleanup: 'confirmed',
        outcome: {
          kind: 'completed',
          candidate: JSON.stringify({ facts: [['REQ:L1']], matches: [], queries: ['delivery'] }),
        },
      };
    }
  }
  const supervisor = new TestHost(
    f.ctx,
    native,
    new AgentRunner(2),
    new Map<string, import('../../src/host/execution/supervisor').Recipe>([
      [CODING_RECIPE, recipe.coding],
      [REVIEW_RECIPE, recipe.coding.review],
      [REPAIR_RECIPE, recipe.coding.review],
      [SOLUTION_RECIPE, recipe],
      [TASK_RECIPE, recipe],
    ]),
    new AgentModels({}),
    config,
  );
  return {
    supervisor,
    advance: (t: SolutionTarget, verified: string | null) =>
      recipe.delivery.advance(f.workspace, t, AbortSignal.timeout(30000), supervisor, verified),
    delivery: (raw: Record<string, unknown>) =>
      recipe.delivery.operate(f.workspace, parseDeliveryCommand(raw), AbortSignal.timeout(30000)),
    send: (cmd: SolutionCommand | TaskPlanCommand | CodingCommand) =>
      recipe.operate(f.workspace, cmd, AbortSignal.timeout(30000), supervisor),
  };
}
