/** Published DSH services with an in-memory workspace table, model registry and child transport. */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Context } from '@deepseek-ai/cordis';
import { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace';
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller';
import { createScope } from '@deepseek-ai/dsh-scope';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { apply as registerSpawn } from '@deepseek-ai/dsh-subagent-spawn-in-process';

const outfile = resolve('.cache/tests/harness.mjs');
await build({
  stdin: {
    contents: `
      export * from './src/host/workspaceRegistry';
      export { bindTool } from './src/host/execution/tools';
      export { AgentModels } from './src/host/execution/models';
      export { AgentRunner } from './src/host/execution/runner';
      export { WorkspaceParents, parentId } from './src/host/execution/parents';
      export { inspectProvider } from './src/host/delegation/capabilities';
      export { delegationServices, answer } from './tests/support/delegation';
    `,
    resolveDir: process.cwd(),
  },
  outfile,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  bundle: true,
  loader: { '.jsonc': 'text' },
});
const {
  resolveWorkspace,
  currentWorkspace,
  AgentModels,
  AgentRunner,
  WorkspaceParents,
  parentId,
  inspectProvider,
  delegationServices,
  bindTool,
  answer,
} = await import(pathToFileURL(outfile).href);

const ctx = new Context();
const registry = new WorkspaceRegistry(ctx);
const roots = [process.cwd(), resolve('src')];
const entity = { id: 'w', title: 'Workspace', defaultEnvironmentId: 'main', sessionIds: [] };
// Only replace storage. DSH chooses the main resource and rejects missing environments.
registry.environmentTable = new Map([
  ['main', { resources: roots.map((path) => ({ type: 'directory', path })) }],
]);
const view = { environments: registry.environments, list: () => [entity] };
const w = resolveWorkspace(view, entity);
assert.equal(w.path, roots[0]);
assert.notEqual(parentId(w), parentId(resolveWorkspace(view, { ...entity, id: 'same-title' })));
assert.equal(currentWorkspace(view, w), entity);
registry.environmentTable.get('main').resources.reverse();
assert.equal(resolveWorkspace(view, entity).path, roots[1]);
assert.equal(currentWorkspace(view, w), undefined);
registry.environmentTable.clear();
assert.throws(() => resolveWorkspace(view, entity), { status: 409 });

ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
ctx.provide('llm', {
  listProviders: () => [
    { id: 'p', name: 'Local' },
    { id: 'bad', name: 'Unavailable' },
  ],
  listModels(id) {
    if (id === 'bad') throw Error('private detail');
    return [{ id: 'm', name: 'Model' }];
  },
  resolveModelInfo: () => ({
    reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
  }),
});
const models = new AgentModels({});
let detach;
models.attach({
  modelController: new ModelController(ctx),
  effect(setup) {
    detach = setup();
  },
});
const signal = AbortSignal.timeout(10000);
const catalog = await models.catalog(signal);
assert.equal(catalog.partial, true);
assert.ok(!JSON.stringify(catalog).includes('private detail'));
assert.equal((await models.options(signal)).reasoningEffort, 'high');

const { ctx: services, workspace, providers, events } = delegationServices();
registerSpawn(
  {
    subagents: {
      registerProvider(p) {
        providers.set(p.name, p);
      },
    },
  },
  { providerName: 'spawn' },
);
const spawn = providers.get('spawn');
assert.equal(inspectProvider({ ...spawn, start() {} }).status, 'incompatible');
ctx.provide('systemPrompt', { tools() {} });
await ctx.plugin(ToolsService);
const tools = ctx.tools;
services.tools = tools;
const listeners = new Set();
const agents = new Map();
const get = services.agents.get;
services.agents.get = (id) => agents.get(id) ?? get(id);
services.on = (type, fn) => {
  if (type === 'agent/created') listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
let inspect, inspectionError;
services.subagents.startActivation = async (spec) => {
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.agentOptions.reasoningEffort, 'high');
  assert.equal('outputSchema' in spec, false);
  const agent = {
    session: { id: spec.childId, header: { parentSession: spec.parent.session.id } },
  };
  let scope;
  await ctx.plugin(
    Object.assign(
      (inner) => {
        scope = createScope(inner, agent);
      },
      { inject: ['tools', 'systemPrompt'] },
    ),
  );
  agent.ctx = scope.ctx;
  agents.set(spec.childId, agent);
  try {
    for (const fn of listeners) fn({ agent, source: 'startup' });
    try {
      await inspect?.(agent);
    } catch (error) {
      inspectionError = error;
      throw error;
    }
    return {
      childId: spec.childId,
      result: Promise.resolve(answer),
      async dispose() {
        agents.delete(spec.childId);
        await scope.dispose();
      },
    };
  } catch (error) {
    inspectionError = error;
    await scope.dispose();
    agents.delete(spec.childId);
    throw error;
  }
};
const parents = new WorkspaceParents(services);
const runner = new AgentRunner(2);
const run = (overrides = {}) =>
  runner.runOnce(
    parents.owner(workspace, models),
    {
      label: 'test',
      prompt: 'test',
      tools: [],
      access: { edits: false },
      ...overrides,
    },
    { signal, deadlineMs: Date.now() + 5000 },
  );
const missing = await run();
assert.deepEqual(missing.outcome, { kind: 'failed', code: 'POLICY_DENIED' });
const entries = new Map();
const root = {
  include(source) {
    this.source = source;
    return () => {
      this.source = undefined;
    };
  },
  get(name, agent) {
    return entries.get(name) ?? this.source.get(name, agent);
  },
  getAll(agent) {
    return [...entries.values(), ...this.source.getAll(agent)];
  },
};
const remove = tools.setRoot(root);
entries.set('run_code', { name: 'run_code' });
const ptc = await run();
assert.deepEqual(ptc.outcome, missing.outcome);
await remove();
await ctx.plugin(NativeRegistry);
inspectionError = undefined;
const tool = (name) =>
  bindTool(
    {
      name,
      description: 'fixture',
      parameters: { type: 'object' },
      async execute() {
        return 'ok';
      },
    },
    () => true,
    signal,
  );
const read = tool('read');
const write = tool('apply_patch');
const unregisterRead = tools.register(read);
const unregisterWrite = tools.register(write);
inspect = (agent) => {
  assert.deepEqual(
    tools.getAll(agent).map((tool) => tool.name),
    ['read'],
  );
  const exec = { agent, name: 'read', definition: read };
  assert.equal(tools.checkGuards(exec), undefined);
  assert.ok(tools.checkGuards({ ...exec, definition: { ...read } }));
  assert.ok(tools.checkGuards({ agent, name: write.name, definition: write }));
  const late = tools.register(tool('edit'));
  assert.ok(tools.checkGuards({ agent, name: 'edit', definition: tools.get('edit', agent) }));
  late();
  unregisterRead();
  const replace = tools.register({ ...read });
  assert.ok(tools.checkGuards(exec));
  replace();
};
const result = await run({ tools: ['read'] });
if (inspectionError) throw inspectionError;
assert.deepEqual(result.outcome, { kind: 'completed', candidate: 'answer' });
unregisterWrite();
assert.equal(listeners.size, 0);
assert.equal(agents.size, 0);
assert.equal(events.filter((e) => e === 'release').length, 3);

// Cordis must wait for our lease when archiving one session or deleting a whole set.
const unsubscribe = ctx.on('workspace/session-stop', ({ sessionIds }) =>
  parents.stopSessions(new Set(sessionIds)),
);
for (const removeTree of [false, true]) {
  const entered = Promise.withResolvers();
  inspect = (agent) => {
    entered.resolve(agent.session.id);
  };
  const active = run();
  const child = await Promise.race([
    entered.promise,
    active.then(() => assert.fail('Missing activation')),
  ]);
  const parent = parentId(workspace);
  if (removeTree) await registry.stopDeletionSet(parent, [parent, child]);
  else await registry.stopSessionActivity(parent);
  assert.equal(agents.size, 0);
  assert.equal(events.at(-1), 'release');
  assert.notEqual((await active).outcome.kind, 'completed');
}
await unsubscribe();
inspect = () => {
  services.workspaceRegistry.environments.mainDirectory = () => roots[1];
};
assert.notEqual((await run()).outcome.kind, 'completed');
assert.equal(agents.size, 0);
await runner.close();
await detach();
await assert.rejects(models.catalog(signal));
await ctx.fiber.dispose();
console.log(
  'Published DSH workspace, model catalog, spawn registration, tool roots, scoped guards, stop dispatch and root changes passed.',
);
