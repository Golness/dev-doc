import { agentDiagnostics } from './errors';
import { prepareTask, type Setup, type Task } from '../skills/task';
import { isolatedAccess } from './access';
import type { ActivityPhase, SubagentAddress } from '../../shared/agentRun';
/** One owner per injected service. No business queue or implicit retries here. */
import { agentErrors, runErrors } from '../../shared/errors/agent';
import { defaults, parseDefaults, type Defaults } from '../../shared/defaults';
import { diagnostic } from './diagnostic';
import { AppError } from '../../shared/errors';
import type { RegisteredWorkspace } from '../contracts';
const MAX_CALL_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;

export function withinCallBudget(payload: object) {
  return Buffer.byteLength(JSON.stringify(payload)) <= MAX_CALL_BYTES;
}

export interface Activation {
  childId: string;
  result: Promise<{
    stopReason: string;
    output: readonly { type: string; text?: string }[];
    diagnostic?: string;
  }>;
  dispose(): Promise<void>;
}

export interface NativeScope {
  readonly names: readonly string[];
  readonly skills: readonly string[];
  /** The authenticated child alone can report successful calls. Do not retain raw content. */
  readonly observe: (name: string, text: string) => void;
  readonly ready: () => boolean;
}

export interface ApprovedCall {
  skillSetup?: Setup;
  skillEnvironment?: string;
  nativeScope?: NativeScope;
  access?: import('./access').TaskAccess;
  skill?: import('./skills').SkillMessage;
  /** Optional bindings may warn. Required bindings withhold the candidate without a receipt. */
  requireSkill?: boolean;
  /** Only transient diagnostics opt in. Never attach details to durable job outcomes. */
  captureErrors?: boolean;
  onUsage?: (total: number | undefined) => void;
  /** An explicit, validated route for a one-off call. Never changes saved settings. */
  selection?: import('../../shared/agentModels').AgentModel;
  label: string;
  prompt: string;
  /** Native DSH names are local-only. TaskTool definitions are portable. */
  tools: readonly (string | import('./tools').TaskTool)[];
  readers?: readonly import('./resources').Reader[];
}
/** Only the runner may attach a live task, after admission and before reservation. */
export type PreparedCall = ApprovedCall & { task?: Task };
export interface Isolation {
  readonly subagent?: SubagentAddress;
  skillConfirmed?(): boolean;
  failureDetail?(): string | undefined;
  start(signal: AbortSignal): Promise<Activation>;
  verify(child: Activation): boolean;
  dispose(): Promise<void>;
}
type Invalidation =
  | typeof agentErrors.scope
  | typeof runErrors.policyDenied
  | typeof runErrors.reasoningLoop;
export interface Owner {
  reserve(
    call: PreparedCall,
    signal: AbortSignal,
    invalidate: (reason?: Invalidation) => void,
    onModel?: ModelObserver,
  ): Isolation;
}
export type ModelObserver = (
  stage: 'waiting' | 'thinking' | 'generating',
  characters: number,
) => void;
/** Observers never receive model text, nor can they interfere with execution. */
export function reportUsage(observer: ApprovedCall['onUsage'], tokens: unknown) {
  if (!observer) return;
  try {
    const value =
      typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0
        ? tokens
        : undefined;
    void Promise.resolve(observer(value)).catch(() => {});
  } catch {
    /* A disconnected observer cannot change a model response. */
  }
}

export function reportModel(
  observer: ModelObserver | undefined,
  phase: unknown,
  characters: unknown,
) {
  if (
    !observer ||
    (phase !== 'waiting' && phase !== 'thinking' && phase !== 'generating') ||
    typeof characters !== 'number' ||
    !Number.isSafeInteger(characters) ||
    characters < 0
  )
    return;
  try {
    void Promise.resolve(observer(phase, characters)).catch(() => {});
  } catch {
    /* The observer is not part of the model run. */
  }
}
export type Phase = ActivityPhase;
type ExecutionStage = 'START' | 'EXECUTION';
export type Outcome =
  | { kind: 'completed'; candidate: string }
  | { kind: 'failed'; code: string }
  | { kind: 'cancelled' };
export type AfterCommit = (id: string, signal: AbortSignal) => Promise<void>;
export interface Receipt {
  /** Host-local only. The supervisor awaits this after checking the durable terminal state. */
  afterCommit?: AfterCommit;
  skillConfirmed?: boolean;
  /** Only known DSH failure reasons leave the activation boundary. */
  stopReason?: 'aborted' | 'error' | 'max-tokens' | 'refusal';
  detail?: string;
  outcome: Outcome;
  cleanup: 'confirmed' | 'unknown';
}
export interface RunContext {
  signal: AbortSignal;
  /** Absolute Unix time in milliseconds, including startup. */
  deadlineMs: number;
  onActivity?: (phase: Phase, subagent?: SubagentAddress) => void;
  onModel?: ModelObserver;
}

/** A call site receives a bound executor. It never needs a provider name or a DSH handle. */
export interface CallExecutor {
  runOnce(
    workspace: RegisteredWorkspace,
    call: ApprovedCall,
    context: RunContext,
  ): Promise<Receipt>;
}

function executionFailure(cause: unknown, stage: ExecutionStage) {
  if (cause instanceof AppError) {
    switch (cause.code) {
      case agentErrors.skillUnavailable:
      case agentErrors.catalogUnavailable:
      case agentErrors.modelUnavailable:
      case agentErrors.parent:
      case agentErrors.scope:
      case agentErrors.unavailable:
      case runErrors.providerChanged:
      case runErrors.policyDenied:
      case runErrors.invalidOutput:
      case runErrors.invalidCall:
      case runErrors.closed:
      case runErrors.startTemporary:
        return cause.code;
    }
  }
  if (cause instanceof Error && 'code' in cause) {
    if (cause.code === 'EPERM' || cause.code === 'EACCES') return runErrors.permissionDenied;
    if (stage === 'START') {
      switch (cause.code) {
        case 'NO_PROVIDER':
          return agentErrors.unavailable;
        case 'UNSUPPORTED_CAPABILITY':
          return runErrors.policyDenied;
        case 'UNAUTHORIZED':
        case 'INVALID_CWD':
          return agentErrors.parent;
        case 'PROVIDER_CHANGED':
          return runErrors.providerChanged;
        case 'ACTIVATION_LIMIT_REACHED':
        case 'EAGAIN':
          return runErrors.startTemporary;
        case 'DRAINING':
          return runErrors.closed;
      }
    }
  }
  return stage === 'START' ? runErrors.startFailed : runErrors.executionFailed;
}

function failed(code: string): Receipt {
  return { outcome: { kind: 'failed', code }, cleanup: 'confirmed' };
}

/** Service-local capacity stays occupied until both disposers settle. */
export class AgentRunner {
  private readonly closing = new AbortController();
  private readonly pending = new Set<Promise<Receipt>>();
  private quarantined = 0;
  private reserved = 0;
  constructor(
    limitOrSource: number | { readonly agents: Defaults['agents'] } = defaults.agents.concurrency,
    startupMs = defaults.agents.startupMs,
    executionMs = defaults.agents.executionMs,
  ) {
    if (typeof limitOrSource !== 'number') {
      this.source = limitOrSource;
      return;
    }
    try {
      this.source = parseDefaults({
        agents: { concurrency: limitOrSource, startupMs, executionMs },
      });
    } catch {
      throw new RangeError(agentDiagnostics.invalidLimit);
    }
  }
  private readonly source: { readonly agents: Defaults['agents'] };
  get limit() {
    return this.source.agents.concurrency;
  }
  get scheduleMs() {
    return this.source.agents.scheduleMs;
  }
  get probeMs() {
    return this.source.agents.probeMs;
  }
  get available() {
    return this.closing.signal.aborted
      ? 0
      : Math.max(0, this.limit - this.reserved - this.quarantined);
  }
  runOnce(owner: Owner, call: ApprovedCall, context: RunContext): Promise<Receipt> {
    if (this.closing.signal.aborted) return Promise.resolve(failed(runErrors.closed));
    if (!this.available) return Promise.resolve(failed(runErrors.busy));
    if (call.requireSkill && !call.skill)
      return Promise.resolve(failed(agentErrors.skillUnavailable));
    let frozen: ApprovedCall;
    try {
      if (
        'task' in call ||
        !Number.isSafeInteger(context.deadlineMs) ||
        !call.label.trim() ||
        !call.prompt.trim() ||
        !withinCallBudget(call)
      )
        return Promise.resolve(failed(runErrors.invalidCall));
      frozen = {
        ...call,
        nativeScope: call.nativeScope && {
          ...call.nativeScope,
          names: [...call.nativeScope.names],
          skills: [...call.nativeScope.skills],
        },
        access:
          call.access?.nativeTools === false
            ? isolatedAccess
            : call.access && structuredClone(call.access),
        selection: call.selection && { ...call.selection },
        tools: call.tools.map((tool) =>
          typeof tool === 'string'
            ? tool
            : {
                name: tool.name,
                description: tool.description,
                parameters: structuredClone(tool.parameters),
                execute: tool.execute.bind(tool),
              },
        ),
        readers: call.readers?.map((reader) => ({
          name: reader.name,
          field: reader.field,
          description: reader.description,
          read: reader.read.bind(reader),
        })),
        skill: call.skill && structuredClone(call.skill),
      };
    } catch {
      // Non-serializable metadata must never consume an admission slot.
      return Promise.resolve(failed(runErrors.invalidCall));
    }
    // Shrinking capacity only affects new admissions. In-flight calls keep both deadlines.
    const limits = this.source.agents;
    this.reserved++;
    // Defer setup so even synchronous re-entry sees the registered owner.
    const work = Promise.resolve()
      .then(() => this.execute(owner, frozen, context, limits))
      .then((receipt) => {
        if (receipt.cleanup === 'unknown') this.quarantined++;
        return receipt;
      })
      .finally(() => {
        this.reserved--;
        this.pending.delete(work);
      });
    this.pending.add(work);
    return work;
  }
  async close() {
    this.closing.abort();
    await Promise.allSettled([...this.pending]);
    if (this.quarantined) throw new AppError(agentDiagnostics.cleanupUnconfirmed);
  }
  private async execute(
    owner: Owner,
    call: PreparedCall,
    ctx: RunContext,
    limits: Defaults['agents'],
  ): Promise<Receipt> {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.closing.signal, ctx.signal, controller.signal]);
    const notify = (phase: Phase, subagent?: SubagentAddress) => {
      try {
        void Promise.resolve(ctx.onActivity?.(phase, subagent)).catch(() => {});
      } catch {
        /* Observers cannot control the run. */
      }
    };
    let scope: Isolation | undefined;
    let activation: Activation | undefined;
    let pending: Promise<Activation> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let invalidated: Invalidation | undefined;
    const invalidate = (reason: Invalidation = agentErrors.scope) => {
      // Ownership can disappear while the normal teardown signal is already aborted.
      invalidated ??= reason;
      controller.abort();
    };
    let stage: ExecutionStage = 'START';
    const arm = (ms: number) => {
      clearTimeout(timeout);
      const remaining = Math.min(ms, ctx.deadlineMs - Date.now());
      const expire = () => {
        timedOut = true;
        controller.abort();
      };
      if (remaining <= 0) expire();
      else timeout = setTimeout(expire, remaining);
    };
    let rejectAbort: (reason: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const stop = () => rejectAbort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    void aborted.catch(() => {});
    let receipt = failed(runErrors.startFailed);
    try {
      arm(limits.startupMs);
      signal.throwIfAborted();
      notify('starting');
      if (call.skillSetup) {
        const setup = await call.skillSetup(call.skillEnvironment ?? '', signal);
        call.task = await prepareTask(setup, signal);
        signal.throwIfAborted();
      }
      scope = owner.reserve(call, signal, invalidate, ctx.onModel);
      signal.throwIfAborted();
      pending = scope.start(signal).then((child) => {
        void child.result.catch(() => {});
        return child;
      });
      activation = await Promise.race([pending, aborted]);
      signal.throwIfAborted();
      if (!scope.verify(activation)) throw new AppError(agentErrors.scope, 403);
      stage = 'EXECUTION';
      arm(limits.executionMs);
      notify('executing', scope.subagent);
      const result = await Promise.race([activation.result, aborted]);
      if (!scope.verify(activation)) invalidate();
      signal.throwIfAborted();
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) {
        receipt = failed(runErrors.outputLimit);
      } else if (result.stopReason === 'completed') {
        // Scene parsers validate the final assistant text against their evidence and schema.
        const candidate = result.output
          .filter((part) => part.type === 'text')
          .map((part) => {
            if (typeof part.text !== 'string') throw new AppError(runErrors.invalidOutput);
            return part.text;
          })
          .join('');
        if (call.task?.leaks(candidate)) throw new AppError(runErrors.invalidOutput);
        receipt = candidate.trim()
          ? { outcome: { kind: 'completed', candidate }, cleanup: 'confirmed' }
          : failed(runErrors.emptyResult);
        if (call.task && !call.skill && !scope.skillConfirmed?.())
          receipt = failed(agentErrors.skillUnavailable);
        if (call.skill) {
          receipt.skillConfirmed = scope.skillConfirmed?.() === true;
          if (call.requireSkill && !receipt.skillConfirmed)
            receipt = failed(agentErrors.skillUnavailable);
        }
      } else {
        const reason = result.stopReason;
        const code =
          reason === 'aborted'
            ? runErrors.backendAborted
            : reason === 'refusal'
              ? runErrors.refused
              : reason === 'max-tokens'
                ? runErrors.maxTokens
                : runErrors.modelFailed;
        receipt = failed(code);
        // Backend extensions are failures too, but their arbitrary values stay private.
        switch (result.stopReason) {
          case 'aborted':
          case 'error':
          case 'max-tokens':
          case 'refusal':
            receipt.stopReason = result.stopReason;
        }
        if (call.captureErrors)
          receipt.detail = scope.failureDetail?.() ?? diagnostic(result.diagnostic);
      }
    } catch (cause) {
      receipt = timedOut
        ? failed(stage === 'START' ? runErrors.startTimeout : runErrors.executionTimeout)
        : signal.aborted
          ? { outcome: { kind: 'cancelled' }, cleanup: 'confirmed' }
          : failed(executionFailure(cause, stage));
      if (
        call.captureErrors &&
        receipt.outcome.kind === 'failed' &&
        (receipt.outcome.code === runErrors.startFailed ||
          receipt.outcome.code === runErrors.executionFailed)
      )
        receipt.detail = scope?.failureDetail?.() ?? diagnostic(cause);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      controller.abort();
      notify('cleaning');
      // A cancelled start may still publish a handle. Drain it before freeing capacity.
      activation ??= await pending?.catch(() => undefined);
      try {
        await activation?.dispose();
      } catch {
        receipt.cleanup = 'unknown';
      }
      try {
        await scope?.dispose();
      } catch {
        receipt.cleanup = 'unknown';
      }
      if (call.task) {
        if (receipt.detail && call.task.leaks(receipt.detail)) delete receipt.detail;
        try {
          await call.task.teardown();
        } catch {
          receipt.cleanup = 'unknown';
        }
        call.task.report(
          receipt.cleanup === 'confirmed' && !invalidated ? receipt.outcome.kind : 'failed',
        );
      }
    }
    // Never expose a candidate to an acceptor after losing cleanup or ownership.
    if (receipt.cleanup !== 'confirmed')
      return { outcome: { kind: 'failed', code: agentErrors.cleanup }, cleanup: 'unknown' };
    if (ctx.signal.aborted || this.closing.signal.aborted)
      return { outcome: { kind: 'cancelled' }, cleanup: 'confirmed' };
    if (invalidated) return failed(invalidated);
    return receipt;
  }
}
