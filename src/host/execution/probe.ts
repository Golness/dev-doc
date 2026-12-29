/** An ephemeral diagnostic, bound to this HTTP connection and the current workspace. */
import { agentErrors } from '../../shared/errors/agent';
import { defaults } from '../../shared/defaults';
import type { ServerResponse } from 'node:http';
import { PROBE_STREAM_BYTES, type ProbeTarget, type ProbeEvent } from '../../shared/agentProbe';
import { PROBE_PROMPT, probeReply } from './probeText';
import type { RegisteredWorkspace } from '../contracts';
import type { Supervisor } from './supervisor';
import { AppError } from '../../shared/errors';
import { streamAgent } from './stream';
import type { ActivityPhase } from '../../shared/agentRun';
import { diagnostic } from './diagnostic';
import { isolatedAccess } from './access';

export async function probe(
  response: ServerResponse,
  supervisor: Pick<Supervisor, 'runOnce' | 'delegations'>,
  workspace: RegisteredWorkspace,
  input: ProbeTarget,
  signal: AbortSignal,
  probeMs = defaults.agents.probeMs,
) {
  if (input.workspaceId !== workspace.id) throw new AppError(agentErrors.testParent, 409);
  signal.throwIfAborted();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  type Progress = Extract<ProbeEvent, { phase: ActivityPhase }>;
  type Result = Exclude<ProbeEvent, Progress>;
  const fail = (code: string, detail?: string): Result => ({
    phase: 'failed',
    elapsedMs: elapsed(),
    code,
    detail,
  });
  // Only three small progress records are possible for a probe.
  const progressBytes = 512;
  return streamAgent<Progress, Result>(
    response,
    signal,
    { progressBytes, terminalBytes: PROBE_STREAM_BYTES - progressBytes },
    async (emit) => {
      const context = {
        signal,
        deadlineMs: Date.now() + probeMs,
        onActivity: (phase: ActivityPhase) => emit({ phase, elapsedMs: elapsed() }),
      };
      const receipt =
        'provider' in input
          ? await supervisor.delegations.probe(workspace, input.provider, context)
          : await supervisor.runOnce(
              workspace,
              {
                label: 'DevDoc · Subagent test',
                access: isolatedAccess,
                prompt: PROBE_PROMPT,
                tools: [],
                selection: input.selection,
                captureErrors: true,
              },
              context,
            );
      const detail = 'detail' in receipt ? receipt.detail : undefined;
      if (receipt.cleanup !== 'confirmed') return fail(agentErrors.testCleanup, detail);
      if (signal.aborted || receipt.outcome.kind === 'cancelled')
        return fail(agentErrors.testStopped);
      if (receipt.outcome.kind === 'failed') {
        if (receipt.outcome.code === agentErrors.parent) return fail(agentErrors.testParent);
        return fail(receipt.outcome.code, detail);
      }
      const reply =
        'reply' in receipt.outcome ? receipt.outcome.reply : probeReply(receipt.outcome.candidate);
      return { phase: 'completed', elapsedMs: elapsed(), reply };
    },
    (error) =>
      fail(
        error instanceof AppError && error.code === agentErrors.parent
          ? agentErrors.testParent
          : agentErrors.testFailed,
        diagnostic(error),
      ),
  );
}
