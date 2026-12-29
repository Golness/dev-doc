import { currentWorkspace, resolveWorkspace } from '../workspaceRegistry';
import { agentDiagnostics } from './errors';
/** Host owns live activations. Only the Worker can grant work or accept a result. */
import { agentErrors, runErrors } from '../../shared/errors/agent';
import type { AgentModels } from './models';
import { PromptExecutor, type PromptPermissions } from './promptExecutor';
import type { PromptSkills } from './skills';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../shared/errors';
import { object, textValue, count, flag } from '../../shared/agentValues';
import { JOB_LIMITS, parseJob, parseList, type AgentCommand } from '../../shared/agentJobs';
import type { RegisteredWorkspace } from '../contracts';
import {
  AgentRunner,
  type ApprovedCall,
  type CallExecutor,
  type Receipt,
  type RunContext,
} from './runner';
import type { SessionId } from '../../shared/dsh-identity';
import type { Services } from './activation';
import { parentId, scopeOf, WorkspaceParents } from './parents';
import { Delegations, type DelegationCall } from '../delegation/delegations';
import type { HostConfig } from '../../shared/settings';

// Leave renewal and acknowledgement headroom within the Worker's execution lease.
const RENEW_INTERVAL_MS = 10_000;
const EXECUTION_TOKEN_BYTES = 32;
const ACK_TIMEOUT_MS = 10_000;
const MAX_GRANT_INPUT_BYTES = 16 * 1024;

function parseGrant(value: unknown) {
  const envelope = object(value, 'kind grant');
  if (envelope.kind !== 'claim') throw new AppError(agentErrors.response);
  if (envelope.grant === null) return null;
  const v = object(envelope.grant, 'id attempt step recipe session inputs reducing deadline');
  if (!Array.isArray(v.inputs) || v.inputs.length === 0 || v.inputs.length > JOB_LIMITS.inputs)
    throw new AppError(agentErrors.response);
  return {
    id: textValue(v.id),
    attempt: count(v.attempt, JOB_LIMITS.attempts),
    step: count(v.step, JOB_LIMITS.steps - 1),
    recipe: textValue(v.recipe),
    session: textValue(v.session),
    inputs: v.inputs.map((item) => textValue(item, MAX_GRANT_INPUT_BYTES)),
    reducing: flag(v.reducing),
    deadline: count(v.deadline, Number.MAX_SAFE_INTEGER),
  };
}
type Grant = NonNullable<ReturnType<typeof parseGrant>>;
/** Static Host policies only. Input references must be immutable and resolved within this workspace. */
interface RecipePolicy {
  plan(
    workspace: RegisteredWorkspace,
    inputRef: string,
  ): {
    inputs: string[];
    reduce: boolean;
    flow?: { id: string; workspace: string; project: string; directory: string; path: string };
  };
  accept(workspace: RegisteredWorkspace, grant: Grant, candidate: string): boolean;
}
/** Trusted business recipes resolve scoped references only after a Worker grant. */
export interface ArtifactRecipe {
  readonly maxRuns: 1;
  plan: RecipePolicy['plan'];
  execute(
    workspace: RegisteredWorkspace,
    inputRef: string,
    context: RunContext,
    supervisor: Supervisor,
  ): Promise<Receipt>;
}
export type Recipe =
  | ArtifactRecipe
  | (RecipePolicy &
      (
        | {
            readonly delegate?: never;
            readonly maxRuns: 1 | 2 | 3;
            prepare(workspace: RegisteredWorkspace, grant: Grant): ApprovedCall;
          }
        | {
            /** The versioned policy fixes the backend. Never auto-replay an external operation. */
            readonly delegate: DelegationCall['provider'];
            readonly maxRuns: 1;
            prepare(
              workspace: RegisteredWorkspace,
              grant: Grant,
            ): Pick<DelegationCall, 'label' | 'prompt'>;
          }
      ));
interface Bridge {
  agentJobs(body: unknown, signal: AbortSignal): Promise<unknown>;
}
function send(native: Bridge, w: RegisteredWorkspace, command: object, signal: AbortSignal) {
  return native.agentJobs({ scope: scopeOf(w), command }, signal);
}
function ack(value: unknown) {
  const reply = object(value, 'kind stop');
  if (reply.kind !== 'ack') throw new AppError(agentErrors.response);
  return flag(reply.stop);
}
export class Supervisor implements CallExecutor {
  private readonly parents: WorkspaceParents;
  readonly delegations: Delegations;
  private readonly closing = new AbortController();
  private readonly live = new Map<
    string,
    {
      id: string;
      attempt: number;
      scope: string;
      parent: SessionId;
      abort: AbortController;
      work: Promise<void>;
    }
  >();
  private readonly loop: Promise<void>;
  private wake?: AbortController;
  private cursor = 0;
  constructor(
    private readonly ctx: Services,
    private readonly native: Bridge,
    readonly runner: AgentRunner,
    private readonly recipes: ReadonlyMap<string, Recipe>,
    private readonly models: AgentModels,
    private readonly config: Pick<
      HostConfig,
      'delegationBackends' | 'prompts' | 'promptExecutions'
    > = {},
  ) {
    this.parents = new WorkspaceParents(ctx);
    this.delegations = new Delegations(ctx, this.parents, runner, config, models);
    this.loop = recipes.size ? this.schedule() : Promise.resolve();
  }
  /** Host composition only. Binding an executor neither activates a task nor exports data. */
  resolveModel(signal: AbortSignal, selection?: HostConfig['subagentModel']) {
    return this.models.options(signal, selection);
  }
  promptExecutor(
    skills: Pick<PromptSkills, 'locate'>,
    permissions?: PromptPermissions,
    settings: Pick<HostConfig, 'prompts' | 'promptExecutions'> = this.config,
  ) {
    return new PromptExecutor(this, skills, settings, permissions);
  }
  /** Short Host calls share the same service pool and parent checks as durable work. */
  runOnce(w: RegisteredWorkspace, call: ApprovedCall, context: RunContext) {
    return this.runner.runOnce(this.parents.owner(w, this.models), call, {
      ...context,
      signal: AbortSignal.any([context.signal, this.closing.signal]),
    });
  }
  async stopSessions(sessionIds: readonly SessionId[]) {
    const ids = new Set<string>(sessionIds);
    const draining = this.parents.stopSessions(ids);
    const pending = [...this.live.values()].filter((entry) => ids.has(entry.parent));
    for (const entry of pending) entry.abort.abort();
    const [cleanup] = await Promise.allSettled([draining, ...pending.map((entry) => entry.work)]);
    if (cleanup.status === 'rejected') throw cleanup.reason;
  }
  async close() {
    this.closing.abort();
    const drained = Promise.allSettled([this.runner.close()]);
    await this.loop;
    await Promise.allSettled([...this.live.values()].map((entry) => entry.work));
    const [result] = await drained;
    if (result.status === 'rejected') throw result.reason;
  }
  private async schedule() {
    const signal = this.closing.signal;
    while (!signal.aborted) {
      const wake = (this.wake = new AbortController());
      try {
        const workspaces = this.ctx.workspaceRegistry.list();
        for (
          let n = 0;
          n < workspaces.length &&
          this.live.size < this.runner.limit &&
          this.runner.available > 0 &&
          !signal.aborted;
          n++
        ) {
          const entry = workspaces[this.cursor++ % workspaces.length];
          let w: RegisteredWorkspace;
          try {
            w = resolveWorkspace(this.ctx.workspaceRegistry, entry);
          } catch {
            console.warn(agentDiagnostics.queueUnavailable);
            continue;
          }
          const token = randomBytes(EXECUTION_TOKEN_BYTES).toString('hex');
          const claim = () => send(this.native, w, { op: 'claim', token }, signal);
          const grant = parseGrant(await claim().catch(() => claim()));
          if (!grant) continue;
          const abort = new AbortController();
          const runSignal = AbortSignal.any([abort.signal, signal]);
          const work = this.run(w, grant, token, runSignal)
            .catch(() => {
              // A lost receipt is reconciled through the durable lease, never by replaying the model.
              console.warn(agentDiagnostics.settlementUnconfirmed);
            })
            .finally(() => {
              this.live.delete(token);
              this.wake?.abort();
            });
          this.live.set(token, {
            id: grant.id,
            attempt: grant.attempt,
            scope: scopeOf(w),
            parent: parentId(w),
            abort,
            work,
          });
          if (this.runner.available > 0) wake.abort();
          break;
        }
      } catch {
        if (!signal.aborted) console.warn(agentDiagnostics.queueUnavailable);
      }
      await delay(this.runner.scheduleMs, undefined, {
        signal: AbortSignal.any([signal, wake.signal]),
      }).catch(() => {});
    }
  }
  private async run(w: RegisteredWorkspace, g: Grant, token: string, signal: AbortSignal) {
    const rpc = (command: object) =>
      send(this.native, w, { ...command, token }, AbortSignal.timeout(ACK_TIMEOUT_MS)).then(ack);
    const lease = new AbortController();
    const runSignal = AbortSignal.any([signal, lease.signal]);
    const renew = async () => {
      while (!lease.signal.aborted) {
        await delay(RENEW_INTERVAL_MS, undefined, { signal: lease.signal }).catch(() => {});
        if (lease.signal.aborted) return;
        if (await rpc({ op: 'renew' })) {
          lease.abort();
          return;
        }
      }
    };
    const heartbeat = renew().catch(() => lease.abort());
    const recipe = this.recipes.get(g.recipe);
    let seq = 0;
    let reports = Promise.resolve();
    let receipt: Receipt = {
      outcome: { kind: 'failed', code: runErrors.policyDenied },
      cleanup: 'confirmed',
    };
    try {
      if (!recipe) throw new AppError(agentDiagnostics.unknownRecipe);
      if (g.session !== parentId(w)) throw new AppError(agentErrors.parent, 409);
      const context: RunContext = {
        signal: runSignal,
        deadlineMs: g.deadline,
        onActivity: (phase) => {
          const report = { op: 'report', seq: ++seq, phase };
          reports = reports
            .then(async () => {
              if (await rpc(report)) lease.abort();
            })
            .catch(() => lease.abort());
        },
      };
      if (await rpc({ op: 'renew' })) lease.abort();
      runSignal.throwIfAborted();
      if ('execute' in recipe) {
        if (g.inputs.length !== 1 || g.reducing || g.attempt !== 1)
          throw new AppError(runErrors.policyDenied);
        receipt = await recipe.execute(w, g.inputs[0], context, this);
      } else {
        const execute =
          recipe.delegate === undefined
            ? this.runOnce.bind(this, w, recipe.prepare(w, g))
            : this.delegations.runOnce.bind(this.delegations, w, {
                ...recipe.prepare(w, g),
                provider: recipe.delegate,
              });
        receipt = await execute(context);
        if (receipt.outcome.kind === 'completed') {
          const candidate = receipt.outcome.candidate;
          if (
            Buffer.byteLength(JSON.stringify(candidate)) > JOB_LIMITS.resultBytes ||
            !recipe.accept(w, g, candidate)
          )
            receipt.outcome = { kind: 'failed', code: runErrors.invalidOutput };
        }
      }
    } catch (cause) {
      receipt.outcome = runSignal.aborted
        ? { kind: 'cancelled' }
        : {
            kind: 'failed',
            code:
              cause instanceof AppError && /^[A-Z_]+$/.test(cause.code)
                ? cause.code
                : runErrors.policyDenied,
          };
    } finally {
      await reports;
      lease.abort();
      await heartbeat;
    }

    // A changed main directory revokes the old grant, including during child cleanup.
    if (receipt.outcome.kind === 'completed' && signal.aborted)
      receipt.outcome = { kind: 'cancelled' };
    if (receipt.outcome.kind === 'completed' && !currentWorkspace(this.ctx.workspaceRegistry, w)) {
      receipt.outcome = { kind: 'failed', code: agentErrors.scope };
    }
    const outcome = receipt.outcome;
    const command =
      outcome.kind === 'failed' && outcome.code === runErrors.busy
        ? { op: 'release' }
        : {
            op: 'finish',
            clean: receipt.cleanup === 'confirmed',
            outcome:
              outcome.kind === 'completed' && recipe && 'execute' in recipe
                ? { kind: 'artifact', data: outcome.candidate }
                : outcome.kind === 'failed'
                  ? {
                      ...outcome,
                      transient:
                        outcome.code === runErrors.startTemporary &&
                        recipe &&
                        !('execute' in recipe) &&
                        recipe.delegate === undefined,
                    }
                  : outcome,
          };
    await rpc(command).catch(() => rpc(command));
    if (
      receipt.afterCommit &&
      outcome.kind === 'completed' &&
      receipt.cleanup === 'confirmed' &&
      !signal.aborted
    ) {
      const settled = await agentOperation(
        this.native,
        this,
        w,
        { operation: 'getAgentJob', workspaceId: w.id, id: g.id, after: 0 },
        signal,
      );
      if (
        'id' in settled &&
        settled.id === g.id &&
        settled.attempt === g.attempt &&
        settled.status === 'succeeded' &&
        currentWorkspace(this.ctx.workspaceRegistry, w)
      )
        await receipt.afterCommit(g.id, signal);
    }
  }
  plan(w: RegisteredWorkspace, cmd: Extract<AgentCommand, { operation: 'startAgentJob' }>) {
    const recipe = this.recipes.get(cmd.recipe);
    if (!recipe) throw new AppError(agentErrors.recipeUnavailable, 409);
    const { inputs, reduce, flow } = recipe.plan(w, cmd.inputRef);
    return {
      op: 'create',
      key: cmd.key,
      recipe: cmd.recipe,
      session: parentId(w),
      inputs,
      reduce,
      runs: recipe.maxRuns,
      ...(flow ? { flow } : {}),
    };
  }
  changed(w: RegisteredWorkspace, cmd: AgentCommand) {
    if (cmd.operation === 'cancelAgentJob') {
      for (const entry of this.live.values()) {
        if (entry.scope === scopeOf(w) && entry.id === cmd.id && entry.attempt === cmd.attempt)
          entry.abort.abort();
      }
    }
    this.wake?.abort();
  }
}

/** UI and future tools must supply the actual authorized workspace, never a browser path. */
export async function agentOperation(
  native: Bridge,
  supervisor: Supervisor | undefined,
  w: RegisteredWorkspace,
  cmd: AgentCommand,
  signal: AbortSignal,
) {
  if (cmd.workspaceId !== w.id) throw new AppError(agentErrors.scope, 403);
  const call = (body: object) => send(native, w, body, signal);
  let response: unknown;
  switch (cmd.operation) {
    case 'startAgentJob':
      if (!supervisor) throw new AppError(agentErrors.unavailable, 503);
      response = await call(supervisor.plan(w, cmd));
      break;
    case 'getAgentJob':
      response = await call({ op: 'get', id: cmd.id, after: cmd.after });
      break;
    case 'cancelAgentJob':
    case 'retryAgentJob':
      if (cmd.operation === 'retryAgentJob' && !supervisor)
        throw new AppError(agentErrors.unavailable, 503);
      response = await call({
        op: cmd.operation === 'cancelAgentJob' ? 'cancel' : 'retry',
        id: cmd.id,
        attempt: cmd.attempt,
        key: cmd.key,
      });
      break;
    case 'listAgentJobs': {
      const v = object(await call({ op: 'list', before: cmd.before }), 'kind items cursor');
      if (v.kind !== 'list') throw new AppError(agentErrors.response);
      return parseList({ items: v.items, cursor: v.cursor });
    }
  }
  const envelope = object(response, 'kind job');
  if (envelope.kind !== 'snapshot') throw new AppError(agentErrors.response);
  const job = parseJob(envelope.job);
  if (cmd.operation !== 'getAgentJob') supervisor?.changed(w, cmd);
  return job;
}
