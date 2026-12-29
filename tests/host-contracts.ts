import type { EnvironmentStore, Workspace, SessionStopRequest } from '@deepseek-ai/dsh-workspace';
import type { ModelController } from '@deepseek-ai/dsh-api-settings-controller';
import type { SubagentProvider, SubagentResult } from '@deepseek-ai/dsh-subagent';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { HostWorkspace, WorkspaceRegistry } from '../src/host/contracts';
import type { AgentScope, Provider, Agent } from '../src/host/execution/activation';
import type { ModelScope } from '../src/host/execution/models';
import type { Activation } from '../src/host/execution/runner';
import type { ProcessHandle, Subprocess } from '../src/host/contracts';
import type { SubprocessHandle, SubprocessSpawnSpec } from './fixtures/dsh/subprocess-types';
import type { WorkspaceId, SessionId } from './fixtures/dsh/identity-types';
import type { RegisteredWorkspace } from '../src/host/contracts';
import { Config } from '../src/host/config';
import type { HostConfig } from '../src/host/config';
import type { StandardSchemaV1 } from '@standard-schema/spec';

type Assert<T extends true> = T;

// Both directions matter: our spawn input must be accepted by DSH, and its handle
// must provide every member the Worker supervisor actually consumes.
export type SpawnInputFitsHost = Assert<
  Parameters<Subprocess['spawn']>[0] extends SubprocessSpawnSpec ? true : false
>;
export type HostHandleFitsSupervisor = Assert<
  SubprocessHandle extends ProcessHandle ? true : false
>;
export type WorkspaceBrandFitsHost = Assert<
  RegisteredWorkspace['id'] extends WorkspaceId ? true : false
>;
export type SessionBrandFitsHost = Assert<
  RegisteredWorkspace['sessionIds'][number] extends SessionId ? true : false
>;
export type BrandsRemainDistinct = Assert<SessionId extends WorkspaceId ? false : true>;
export const configFitsLoader = Config satisfies StandardSchemaV1<unknown, HostConfig>;

export type WorkspaceFitsHost = Assert<Workspace extends HostWorkspace ? true : false>;
export type RootFitsHost = Assert<
  EnvironmentStore extends WorkspaceRegistry['environments'] ? true : false
>;
export type StopFitsHost = Assert<
  SessionStopRequest extends Parameters<Parameters<AgentScope['on']>[1]>[0] ? true : false
>;
export type CatalogFitsHost = Assert<
  ModelController extends ModelScope['modelController'] ? true : false
>;
export type ProviderFitsHost = Assert<SubagentProvider extends Provider ? true : false>;
export type OutputFitsHost = Assert<
  SubagentResult extends Awaited<Activation['result']> ? true : false
>;
type GuardInput = Parameters<Parameters<Agent['ctx']['tools']['guard']>[0]>[0];
export type ToolFitsGuard = Assert<ToolExecution extends Omit<GuardInput, 'agent'> ? true : false>;
