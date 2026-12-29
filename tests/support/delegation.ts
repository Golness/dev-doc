import assert from 'node:assert/strict';
import { brandString, type Branded } from '@deepseek-ai/dsh-brand';
import type { SessionId, WorkspaceId } from '../../src/shared/dsh-identity';
import { parentId } from '../../src/host/execution/parents';
import type { Agent, Services } from '../../src/host/execution/activation';
import { delegationProviders } from '../../src/shared/delegation';

export const answer = { stopReason: 'completed', output: [{ type: 'text', text: 'answer' }] };
export const childId = brandString<SessionId>('external');
export function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
type Start = Services['subagents']['startActivation'];
type Provider = NonNullable<ReturnType<Services['subagents']['getProvider']>>;
export const provider: Provider = {
  inheritsParentContext: false,
  capabilities: { agentOptions: false },
  start() {
    assert.fail('The provider is owned by DSH');
  },
};

export function delegationServices(workspaceId = 'w', directory = process.cwd()) {
  const members: SessionId[] = [];
  const workspace = new (class {
    id = brandString<WorkspaceId>(workspaceId);
    title = 'Workspace';
    get path() {
      return directory;
    }
    get sessionIds() {
      return members;
    }
    async attachSession(id: SessionId) {
      members.push(id);
    }
  })();
  const parent: Agent = {
    session: { id: parentId(workspace), header: { cwd: workspace.path } },
    ctx: {
      effect: () => assert.fail('No local agent effects'),
      tools: {
        restrict: () => assert.fail('No local policy'),
        guard: () => assert.fail('No local guard'),
      },
    },
  };
  const events: string[] = [];
  const listeners = new Set<Parameters<Services['on']>[1]>();
  const specs: Parameters<Start>[0][] = [];
  const providers = new Map<string, Provider>(delegationProviders.map((key) => [key, provider]));
  let live: Agent | undefined;
  const ctx: Services = {
    agents: {
      get: (id) => (id === parent.session.id ? live : undefined),
      async create() {
        events.push('parent');
        live = parent;
        return {
          agent: parent,
          async dispose() {
            events.push('release');
            live = undefined;
          },
        };
      },
      resume: async () => assert.fail('No persisted fixture'),
    },
    sessionPersistence: { stat: async () => undefined },
    sessionTitle: { rename() {} },
    workspaceRegistry: {
      list: () => [
        {
          id: workspace.id,
          title: workspace.title,
          defaultEnvironmentId: brandString<Branded<'EnvironmentId'>>('main'),
          sessionIds: members,
          attachSession: workspace.attachSession.bind(workspace),
        },
      ],
      environments: { mainDirectory: () => workspace.path },
    },
    tools: { get: () => assert.fail('No local tool lookup'), getAll: () => [] },
    effect: () => assert.fail('No new injection scope'),
    on(type, fn) {
      if (String(type) === 'workspace/session-stop') return () => {};
      assert.equal(type, 'agent/disposed');
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    subagents: {
      getProvider: (key) => providers.get(key),
      async startActivation(spec) {
        specs.push(spec);
        return {
          childId,
          result: Promise.resolve(answer),
          async dispose() {
            events.push('dispose');
          },
        };
      },
    },
  };
  return { ctx, providers, specs, workspace, parent, events, listeners };
}
