/** Opt-in adapter for a trusted DSH provider. No capability is serialized into a prompt. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError } from '../../shared/errors';
import { agentErrors, runErrors } from '../../shared/errors/agent';
import { isDelegationProvider } from '../../shared/delegation';
import type { SkillMessage } from '../execution/skills';
import type { bindTool } from '../execution/tools';
import type { ModelObserver } from '../execution/runner';
import type { TaskAccess } from '../execution/access';

export interface DelegationSession {
  readonly task?: Readonly<Pick<import('../skills/task').Task, 'name' | 'launch'>>;
  readonly access?: TaskAccess;
  readonly signal: AbortSignal;
  readonly readerNames?: readonly string[];
  readonly tools: readonly Pick<
    ReturnType<typeof bindTool>,
    'name' | 'description' | 'parameters'
  >[];
  invoke(name: string, input: unknown, signal?: AbortSignal): Promise<string>;
  readonly skill?: SkillMessage;
  /** Only a provider-side instruction delivery receipt can acknowledge this exact message. */
  confirmSkill(messageId: string): void;
  /** Report characters in this chunk. The shared observer accumulates deltas. */
  model: ModelObserver;
  usage(totalTokens: number | undefined): void;
}

export interface StartRequest {
  readonly agentOptions?: import('../execution/models').AgentOptions;
  readonly parent: object;
  readonly cwd: string;
  readonly label: string;
  readonly prompt: readonly unknown[];
  readonly signal: AbortSignal;
}

interface Handoff {
  accept(request: StartRequest): DelegationSession;
  published(id: string): void;
}

export interface DelegationBridge {
  readonly version: 1;
  readonly taskEnvironment?: boolean;
  supportsAccess?(access: TaskAccess): boolean;
  readonly requiresSession?: boolean;
  dispatch<T>(grant: Handoff, launch: () => Promise<T>): Promise<T>;
}

/**
 * Register the returned object through ctx.subagents.registerProvider.
 * The adapter owns the process and applies task switches. DevDoc tools
 * always use the session, even when the task also permits native backend tools.
 */
export function createScopedDelegationProvider<
  Request extends StartRequest,
  Run extends { readonly id: string; readonly result: Promise<unknown>; dispose(): Promise<void> },
>(
  name: string,
  start: (request: Request, session: DelegationSession | undefined) => Promise<Run>,
  options: {
    agentOptions?: boolean;
    requiresSession?: boolean;
    taskEnvironment?: boolean;
    supportsAccess?: DelegationBridge['supportsAccess'];
  } = {},
) {
  if (!isDelegationProvider(name) || typeof start !== 'function')
    throw new AppError(runErrors.invalidCall);
  // The storage belongs to one provider instance. The ticket is spent before starting the
  // backend and cleared even if DSH rejects startup before reaching the provider.
  const slots = new AsyncLocalStorage<{ ticket?: Handoff }>();
  const devDoc: DelegationBridge = {
    version: 1,
    taskEnvironment: options.taskEnvironment,
    supportsAccess: options.supportsAccess,
    requiresSession: options.requiresSession,
    async dispatch<T>(ticket: Handoff, launch: () => Promise<T>) {
      const slot: { ticket?: Handoff } = { ticket };
      try {
        return await slots.run(slot, launch);
      } finally {
        delete slot.ticket;
      }
    },
  };
  return {
    name,
    inheritsParentContext: false as const,
    capabilities: {
      agentOptions: options.agentOptions === true,
      agentPreset: false,
      depthLimit: false,
    },
    devDoc,
    async start(request: Request) {
      const slot = slots.getStore();
      if (!slot) {
        if (options.requiresSession) throw new AppError(agentErrors.scope, 403);
        return start(request, undefined);
      }
      const ticket = slot.ticket;
      if (!ticket) throw new AppError(agentErrors.scope, 403);
      delete slot.ticket;
      request.signal.throwIfAborted();
      const session = ticket.accept(request);
      const child = await start(request, session);
      ticket.published(child.id);
      return child;
    },
  };
}
