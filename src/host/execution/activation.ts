import { currentWorkspace } from '../workspaceRegistry';
import type { bindTool } from './tools';
/** Public DSH contracts used by both execution adapters. */
import { agentErrors, runErrors } from '../../shared/errors/agent';
import { AppError } from '../../shared/errors';
import type { AgentOptions } from './models';
import type { SessionId } from '../../shared/dsh-identity';
import type { HostWorkspace, RegisteredWorkspace, WorkspaceRegistry } from '../contracts';
import type { DelegationProvider, StartCapability } from '../../shared/delegation';
import { withinCallBudget, type Activation } from './runner';
export type Dispose = () => void | Promise<void>;
interface ToolExecution {
  agent: Agent;
  name: string;
  definition?: object;
  arguments?: unknown;
  host?: object;
}
interface ChildEvents {
  'agent/assistant-stream': (payload: {
    agent: Agent;
    frame: { type: string; chunk?: { type: string; text?: string } };
  }) => void;
  'session/event': (
    session: Agent['session'],
    event: {
      type: string;
      data?: {
        usage?: { totalTokens?: unknown };
        reason?: { kind: string; error?: unknown };
        source?: { kind: string; name?: string; form?: string };
      };
    },
  ) => void;
  'tools/result': (execution: ToolExecution, result: { isError: boolean; value?: unknown }) => void;
  'agent/error': (payload: { agent: Agent; error: unknown }) => void;
}
export interface Agent {
  inject?(message: import('./skills').SkillMessage): void;
  session: {
    id: SessionId;
    header: { cwd?: string; parentSession?: SessionId; origin?: string; isSeeded?: boolean };
  };
  ctx: {
    on?<K extends keyof ChildEvents>(event: K, listener: ChildEvents[K]): Dispose;
    effect(setup: () => Generator<unknown, void>, name: string): Dispose;
    tools: {
      register?(tool: ReturnType<typeof bindTool>): Dispose;
      restrict(filter: { allow?: string[]; deny?: string[] }): unknown;
      guard(check: (exec: ToolExecution) => string | undefined): unknown;
    };
  };
}
export interface ParentHandle {
  agent: Agent;
  dispose(): Promise<void>;
}
interface ActivationRequest {
  delivery: 'caller';
  parent: Agent;
  cwd: string;
  label: string;
  prompt: { type: 'text'; text: string }[];
  signal: AbortSignal;
}
export type ActivationSpec = ActivationRequest &
  (
    | {
        provider: 'spawn';
        childId: SessionId;
        agentOptions: AgentOptions;
      }
    | { provider: DelegationProvider; childId?: never; agentOptions?: AgentOptions }
  );

export type AgentScope = Services & {
  inject?(
    names: ['loader', 'subprocess'],
    setup: (scope: import('../delegation/officialCodex').OfficialScope) => void,
  ): unknown;
  on(
    event: 'workspace/session-stop',
    listener: (request: { readonly sessionIds: readonly SessionId[] }) => Promise<void>,
  ): Dispose;
};

export interface Services {
  agents: {
    get(id: SessionId): Agent | undefined;
    create(options: {
      sessionId: SessionId;
      meta: { cwd: string };
      signal: AbortSignal;
    }): Promise<ParentHandle>;
    resume(options: { resumeSessionId: SessionId; signal: AbortSignal }): Promise<ParentHandle>;
  };
  sessionPersistence: {
    stat(
      id: SessionId,
      options: { signal: AbortSignal },
    ): Promise<{ header: Agent['session']['header'] & { id: SessionId } } | undefined>;
  };
  sessionTitle: { rename(session: Agent['session'], title: string): unknown };
  tools: {
    get(name: string, agent: Agent): object | undefined;
    getAll(agent: Agent): readonly { name: string }[];
  };
  subagents: {
    getProvider(id: string):
      | {
          inheritsParentContext: boolean;
          continuable?: true;
          start?: unknown;
          /** DevDoc-specific, opt-in provider adapter. Stock DSH providers omit this. */
          devDoc?: import('../delegation/bridge').DelegationBridge;
          capabilities: { agentOptions: boolean } & Partial<Record<StartCapability, boolean>>;
        }
      | undefined;
    startActivation(spec: ActivationSpec): Promise<Activation & { childId: SessionId }>;
  };
  on(
    event: 'agent/created' | 'agent/disposed',
    listen: (info: { agent: Agent; source?: string }) => void,
    opts: { global: true },
  ): Dispose;
  effect(setup: () => () => Promise<void>, name: string): unknown;
  workspaceRegistry: WorkspaceRegistry<
    HostWorkspace & { attachSession(id: SessionId): Promise<void> }
  >;
}

/** A same-id replacement does not inherit authority from the original parent. */
export function ownsParent(ctx: Services, workspace: RegisteredWorkspace, parent: Agent) {
  const id = parent.session.id;
  return (
    ctx.agents.get(id) === parent &&
    currentWorkspace(ctx.workspaceRegistry, workspace)?.sessionIds.includes(id) === true
  );
}

export type Provider = ReturnType<Services['subagents']['getProvider']>;

/** Count all data sent to DSH, excluding only live ownership and cancellation handles. */
export function startChecked(
  ctx: Services,
  workspace: RegisteredWorkspace,
  expected: NonNullable<Provider>,
  spec: ActivationSpec,
) {
  const { signal, parent, ...payload } = spec;
  signal.throwIfAborted();
  if (!withinCallBudget(payload)) throw new AppError(runErrors.invalidCall);
  if (!ownsParent(ctx, workspace, parent)) throw new AppError(agentErrors.scope, 403);
  if (ctx.subagents.getProvider(spec.provider) !== expected)
    throw new AppError(runErrors.providerChanged, 409);
  return ctx.subagents.startActivation(spec);
}
