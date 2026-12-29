import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { disabledServers } from '../src/host/delegation/codexConfig';
import { builtin } from '../src/host/skills/directory';
import type { OfficialScope } from '../src/host/delegation/officialCodex';
import { answer, childId, provider, delegationServices, gate } from './support/delegation';
import { agentErrors, runErrors } from '../src/shared/errors/agent';
import { AgentModels } from '../src/host/execution/models';
import { AgentRunner, type Activation } from '../src/host/execution/runner';
import { Supervisor, agentOperation, type Recipe } from '../src/host/execution/supervisor';
import { parseJob } from '../src/shared/agentJobs';
import { workerTest } from './support/agentWorker';
import {
  defaultBackends,
  delegationProviders,
  parseDelegationProviders,
  parseExtraBackends,
} from '../src/shared/delegation';
import { diagnosticPrompt } from '../src/host/delegation/prompt';
import type { Agent, Services } from '../src/host/execution/activation';
import { parseConfig, parseSettings, type HostConfig } from '../src/shared/settings';
import { parseCommand } from '../src/shared/workspace';

const call = { provider: 'codex' as const, label: 'test', prompt: 'Task' };
const context = () => ({ signal: new AbortController().signal, deadlineMs: Date.now() + 10000 });

function fixture(
  native: ConstructorParameters<typeof Supervisor>[1] = {
    agentJobs: async () => assert.fail('No business operations'),
  },
  recipes = new Map<string, Recipe>(),
  config: Pick<HostConfig, 'delegationBackends'> = {},
  limit = 1,
) {
  const services = delegationServices();
  const runner = new AgentRunner(limit);
  const models = new AgentModels({});
  const supervisor = new Supervisor(services.ctx, native, runner, recipes, models, config);
  const external = supervisor.delegations;
  return { ...services, external, runner, supervisor, models };
}

test('delegation commands and backend listings never admit extra authority', () => {
  const valid = { operation: 'testDelegation', workspaceId: 'w', provider: 'acp' };
  assert.deepEqual(parseCommand(valid), valid);
  for (const extra of [
    { workspaceId: ' ' },
    { workspaceId: 'x'.repeat(257) },
    { provider: 'spawn' },
    { provider: 'unregistered' },
    { prompt: 'custom' },
    { sessionId: 's' },
    { cwd: '/' },
    { tools: [] },
    { command: 'node' },
    { selection: {} },
    { token: 'private' },
  ])
    assert.throws(() => parseCommand({ ...valid, ...extra }));
  assert.throws(() => parseCommand({ operation: 'readDelegationProviders', workspaceId: 'w' }));
  const list = defaultBackends.map((entry) => ({
    ...entry,
    status: 'available',
    capabilities: [],
  }));
  assert.deepEqual(parseDelegationProviders(list), list);
  for (const bad of [
    null,
    list.slice(1),
    [list[0], list[0], list[1]],
    [...list, {}],
    ...[
      { status: 'ready' },
      { provider: 'spawn' },
      { secret: 'private' },
      { label: '' },
      { capabilities: ['tools'] },
      { capabilities: ['agentOptions', 'agentOptions'] },
      { status: 'missing', capabilities: ['agentPreset'] },
    ].map((change) => [{ ...list[0], ...change }, ...list.slice(1)]),
  ])
    assert.throws(() => parseDelegationProviders(bad));
});

test('registered backends use caller delivery, the exact workspace and no local options', async (t) => {
  const f = fixture();
  t.after(() => f.supervisor.close());
  assert.deepEqual(
    f.external.providers(),
    defaultBackends.map((entry) => ({
      ...entry,
      capabilities: [],
      status: 'available',
    })),
  );
  assert.deepEqual(f.events, []);
  for (const name of delegationProviders) {
    const phases: string[] = [];
    const receipt = await f.external.runOnce(
      f.workspace,
      { ...call, provider: name },
      {
        ...context(),
        onActivity: (phase) => phases.push(phase),
      },
    );
    assert.deepEqual(receipt, {
      outcome: { kind: 'completed', candidate: 'answer' },
      cleanup: 'confirmed',
    });
    const spec = f.specs.pop();
    assert.ok(spec);
    assert.equal(spec.parent, f.parent);
    assert.deepEqual(spec, {
      provider: name,
      parent: f.parent,
      cwd: f.workspace.path,
      delivery: 'caller',
      signal: spec.signal,
      label: call.label,
      prompt: [{ type: 'text', text: call.prompt }],
    });
    assert.deepEqual(phases, ['starting', 'executing', 'cleaning']);
    assert.deepEqual(f.events.splice(0), ['parent', 'dispose', 'release']);
    assert.equal(f.listeners.size, 0);
  }
  assert.throws(() => parseCommand({ operation: 'delegate', workspaceId: 'w', ...call }));
});

test('provider and request checks reject unsafe calls before opening a workspace', async (t) => {
  const f = fixture();
  t.after(() => f.supervisor.close());
  f.providers.delete('codex');
  f.providers.set('acp', { ...provider, continuable: true as const });
  f.providers.set('claude-code', { ...provider, inheritsParentContext: true });
  assert.deepEqual(
    f.external.providers().map((p) => p.status),
    ['missing', 'incompatible', 'incompatible'],
  );
  for (const name of delegationProviders) {
    const r = await f.external.runOnce(f.workspace, { ...call, provider: name }, context());
    assert.deepEqual(r.outcome, {
      kind: 'failed',
      code: name === 'codex' ? agentErrors.unavailable : runErrors.policyDenied,
    });
  }
  f.providers.set('codex', provider);
  for (const extra of [
    { tools: ['bash'] },
    { skill: {} },
    { selection: {} },
    { readers: [] },
    { cwd: '/' },
    { prompt: ' ' },
    { prompt: '文'.repeat(90000) },
    { prompt: '\n'.repeat(131030) },
  ]) {
    const r = await f.external.runOnce(f.workspace, { ...call, ...extra }, context());
    assert.deepEqual(r.outcome, { kind: 'failed', code: runErrors.invalidCall });
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.specs, []);
});

test('official Codex suppresses unrelated configured MCP servers without exposing TOML', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-config-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'config.toml');
  const read = () => disabledServers({ env: { CODEX_HOME: home } }, new AbortController().signal);
  assert.deepEqual(await read(), []);
  const secret = randomUUID();
  await writeFile(
    file,
    '[mcp_servers.private-server]\ncommand="' + secret + '"\n[mcp_servers.other]\nenabled=false\n',
  );
  assert.deepEqual(await read(), [
    'mcp_servers.private-server.enabled=false',
    'mcp_servers.other.enabled=false',
  ]);
  for (const invalid of [
    '[mcp_servers.devdoc]',
    '[mcp_servers."key.with.dots"]',
    '[bad ' + secret,
  ]) {
    await writeFile(file, invalid);
    await assert.rejects(
      read(),
      (error) => error instanceof Error && !error.message.includes(secret),
    );
  }
});

test('official Codex keeps overlapping credentials separate and drains the cancelled instance', async (t) => {
  const f = fixture(undefined, undefined, {}, 2);
  t.after(() => f.supervisor.close());
  const original = f.providers.get('codex');
  const primary = {
    options: { name: '@deepseek-ai/dsh-subagent-codex', config: { model: 'raw' } },
    fiber: {
      state: 2,
      effectiveConfig: { model: 'stock', env: { CODEX_HOME: join(tmpdir(), randomUUID()) } },
    },
    disabled: false,
    moduleNamespace: { name: 'subagent-codex', apply() {} },
  };
  type Spawn = Parameters<
    Parameters<ReturnType<OfficialScope['isolate']>['provide']>[1]['spawn']
  >[0];
  const launches = new Map<string, (spec: Spawn) => void>();
  const seen = new Map<string, string>();
  const started = gate();
  const release = gate();
  const controllers = [new AbortController(), new AbortController()];
  const passwords = [randomUUID(), randomUUID()];
  let active = 0;
  const runtime: OfficialScope = {
    loader: { entries: () => [primary] },
    effect: (create) => create(),
    subprocess: {
      spawn(request) {
        const value = request.env?.AI_TEST_ES_PASSWORD;
        assert.ok(value);
        assert.equal(request.env?.AI_PROD_ES_PASSWORD, undefined);
        assert.ok(!JSON.stringify(request.argv).includes(value));
        assert.ok(request.argv.includes('sandbox_mode="read-only"'));
        seen.set(request.cwd, value);
        if (seen.size === 2) started.resolve();
        return {
          stdin: undefined,
          stdout: undefined,
          done: Promise.resolve(),
          terminate() {},
          async waitForExit() {
            return true;
          },
        };
      },
    },
    isolate() {
      let spawn: ((spec: Spawn) => void) | undefined;
      return {
        provide(_, service) {
          active++;
          spawn = service.spawn;
          return () => {
            active--;
          };
        },
        plugin(module, options) {
          assert.equal(module, primary.moduleNamespace);
          assert.ok(
            'providerName' in options &&
              typeof options.providerName === 'string' &&
              'model' in options &&
              options.model === 'stock',
          );
          assert.ok(!passwords.some((value) => JSON.stringify(options).includes(value)));
          const name = options.providerName;
          assert.ok(spawn && !f.providers.has(name));
          launches.set(name, spawn);
          f.providers.set(name, { ...provider });
          const fiber = {
            async dispose() {
              f.providers.delete(name);
              launches.delete(name);
            },
          };
          return Object.assign(Promise.resolve(fiber), fiber);
        },
      };
    },
  };
  f.external.attachOfficial(runtime);
  assert.equal(f.external.providers()[0].scoped, true);
  primary.fiber.state = 3;
  assert.equal(f.external.providers()[0].scoped, undefined);
  primary.fiber.state = 2;
  primary.disabled = true;
  assert.equal(f.external.providers()[0].scoped, undefined);
  primary.disabled = false;
  const launch = f.ctx.subagents.startActivation;
  f.ctx.subagents.startActivation = async (spec) => {
    const spawn = launches.get(spec.provider);
    assert.ok(spawn);
    const request: Spawn = {
      argv: ['node', 'wrapper', 'app-server', '--stdio'],
      env: { AI_PROD_ES_PASSWORD: 'stale' },
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1000,
    };
    assert.throws(() => spawn({ ...request, cwd: spec.cwd + '-other' }));
    spawn(request);
    assert.throws(() => spawn(request));
    const handle = await launch(spec);
    return { ...handle, result: release.promise.then(() => answer) };
  };
  const executor = f.external.scoped('codex', { skill: 'trace-diagnose', readers: [] });
  const runs = controllers.map(({ signal }, i) =>
    executor.runOnce(
      f.workspace,
      {
        label: 'isolated ' + i,
        prompt: 'Read the skill',
        tools: [],
        access: { edits: false },
        skillSetup: async (_, s) => ({
          directory: await builtin('trace-diagnose', s),
          workspace: f.workspace.path,
          project: '',
          revision: 1,
          values: { AI_TEST_ES_PASSWORD: passwords[i] },
          sensitive: ['AI_TEST_ES_PASSWORD'],
        }),
      },
      { ...context(), signal },
    ),
  );
  try {
    await Promise.race([
      started.promise,
      Promise.race(runs).then((r) => assert.fail(JSON.stringify(r))),
    ]);
    assert.equal(launches.size, 2);
    assert.equal(active, 2);
    assert.deepEqual(new Set(seen.values()), new Set(passwords));
    assert.equal(f.external.providers().length, 3);
    controllers[0].abort();
    assert.equal((await runs[0]).outcome.kind, 'cancelled');
    assert.equal(active, 1);
    assert.equal(launches.size, 1);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
  assert.equal((await runs[1]).outcome.kind, 'completed');
  assert.equal(f.providers.get('codex'), original);
  assert.equal(active, 0);
  assert.equal(launches.size, 0);
  for (const path of seen.keys()) await assert.rejects(access(path), { code: 'ENOENT' });
});

test('backend registrations accept only public names and labels', () => {
  const alias = { provider: 'local', label: 'Local' };
  assert.throws(() => parseExtraBackends([{ ...alias, executable: 'C:/tools/codex.exe' }]));
  assert.throws(() => parseExtraBackends([{ ...alias, model: 'fixed' }]));
  assert.throws(() => parseSettings({ ...parseConfig({}), delegationBackends: [alias] }));
  assert.throws(() =>
    parseSettings({ ...parseConfig({}), standardsConfigFile: 'D:/config/standards.json' }),
  );
  for (const path of [
    '../config.json',
    '/etc/../config.json',
    'file:///config.json',
    'C:/config.txt',
  ])
    assert.throws(() => parseConfig({ standardsConfigFile: path }));
});

test('only configured registrations and explicitly declared text can be delegated', async (t) => {
  const alias = { provider: 'acp-team', label: 'Team ACP' };
  for (const invalid of [
    null,
    [alias, alias],
    Array(33).fill(alias),
    ...[
      { provider: 'spawn' },
      { provider: 'fork' },
      { provider: 'acp' },
      { provider: '../acp' },
      { label: ' ' },
      { label: 'team\nACP' },
      { command: 'node' },
      { credentials: 'x' },
    ].map((change) => [{ ...alias, ...change }]),
  ])
    assert.throws(() => parseExtraBackends(invalid));
  const config = { delegationBackends: parseExtraBackends([alias]) };
  const name = config.delegationBackends[0].provider;
  const f = fixture(undefined, undefined, config);
  t.after(() => f.supervisor.close());
  f.providers.set(name, { ...provider, capabilities: { agentOptions: true, depthLimit: true } });
  assert.deepEqual(parseDelegationProviders(f.external.providers()).at(-1), {
    ...alias,
    status: 'available',
    capabilities: ['agentOptions', 'depthLimit'],
  });
  const policy = { ...diagnosticPrompt, template: 'Say {word}', outboundFields: ['word'] as const };
  const values = { word: '{word}' };
  for (const bad of [
    { ...policy, template: '{word} {hidden}' },
    { ...policy, outboundFields: ['word', 'word'] as const },
    { ...policy, skill: 'private' },
    { ...policy, tools: [] },
    { ...policy, requires: ['text'] as const },
    ...(['skill', 'readers', 'toolGuard', 'agentOptions', 'depthLimit'] as const).map((item) => ({
      ...policy,
      requires: ['text', 'workspaceCwd', item] as const,
    })),
  ]) {
    const r = await f.external.runPrompt(f.workspace, name, bad, values, context());
    assert.deepEqual(r.outcome, { kind: 'failed', code: runErrors.policyDenied });
  }
  for (const data of [{ ...values, hidden: 'private' }, { word: 'x\0y' }]) {
    const r = await f.external.runPrompt(f.workspace, name, policy, data, context());
    assert.deepEqual(r.outcome, { kind: 'failed', code: runErrors.policyDenied });
  }
  const big = await f.external.runPrompt(
    f.workspace,
    name,
    policy,
    { word: '文'.repeat(90000) },
    context(),
  );
  assert.deepEqual(big.outcome, { kind: 'failed', code: runErrors.invalidCall });
  assert.deepEqual(f.events, []);
  const ok = await f.external.runPrompt(f.workspace, name, policy, values, context());
  assert.equal(ok.outcome.kind, 'completed');
  assert.deepEqual(f.specs[0].prompt, [{ type: 'text', text: 'Say {word}' }]);
  assert.equal('agentOptions' in f.specs[0], false);
  f.ctx.sessionPersistence.stat = async () => {
    config.delegationBackends = [];
    return undefined;
  };
  const denied = await f.external.probe(f.workspace, name, context());
  assert.deepEqual(denied.outcome, { kind: 'failed', code: runErrors.policyDenied });
  assert.equal(f.specs.length, 1);
});

function lifecycle(mode: 'spawn' | 'codex') {
  const f = fixture();
  const { ctx, workspace, providers, parent } = f;
  providers.set('spawn', {
    inheritsParentContext: false,
    capabilities: { agentOptions: true },
    continuable: true as const,
  });
  const route = { provider: 'demo', model: 'test', reasoningEffort: undefined };
  f.models.options = async () => route;
  let child: Agent | undefined;
  let created: Parameters<Services['on']>[1] | undefined;
  const get = ctx.agents.get;
  ctx.agents.get = (id) => (child?.session.id === id ? child : get(id));
  const watch = ctx.on;
  ctx.on = (event, fn, options) => {
    if (event !== 'agent/created') return watch(event, fn, options);
    created = fn;
    return () => {
      created = undefined;
    };
  };
  const controls = {
    stopReason: 'completed',
    dispose: async () => {},
  };
  ctx.subagents.startActivation = async (spec) => {
    f.specs.push(spec);
    if (spec.childId !== undefined) {
      child = {
        session: { id: spec.childId, header: { parentSession: parent.session.id } },
        ctx: {
          tools: { restrict() {}, guard() {} },
          effect(setup) {
            Array.from(setup());
            return () => {};
          },
        },
      };
      created?.({ agent: child, source: 'startup' });
    }
    return {
      childId: spec.childId ?? childId,
      result: Promise.resolve({ ...answer, stopReason: controls.stopReason }),
      dispose: controls.dispose,
    };
  };
  const run = (prompt = call.prompt, signal = context().signal) => {
    const options = { ...context(), signal };
    return mode === 'spawn'
      ? f.supervisor.runOnce(workspace, { label: call.label, prompt, tools: [] }, options)
      : f.external.runOnce(workspace, { ...call, prompt }, options);
  };
  return { ...f, controls, run, drained: () => !created && !f.listeners.size };
}

for (const mode of ['spawn', 'codex'] as const) {
  test(mode + ' rejects missing or incompatible providers before opening a parent', async (t) => {
    const f = lifecycle(mode);
    t.after(() => f.supervisor.close());
    f.providers.delete(mode);
    assert.deepEqual((await f.run()).outcome, { kind: 'failed', code: agentErrors.unavailable });
    f.providers.set(mode, { ...provider, inheritsParentContext: true });
    assert.deepEqual((await f.run()).outcome, { kind: 'failed', code: runErrors.policyDenied });
    assert.deepEqual(f.events, []);
    assert.ok(f.drained());
  });

  test(
    mode + ' checks final request size, provider identity and admission permissions',
    async (t) => {
      const f = lifecycle(mode);
      t.after(() => f.supervisor.close());
      assert.deepEqual((await f.run('a'.repeat(262060))).outcome, {
        kind: 'failed',
        code: runErrors.invalidCall,
      });
      f.ctx.sessionPersistence.stat = async () => {
        const current = f.providers.get(mode);
        assert.ok(current);
        f.providers.set(mode, { ...current });
        return undefined;
      };
      assert.deepEqual((await f.run()).outcome, {
        kind: 'failed',
        code: runErrors.providerChanged,
      });
      assert.equal(f.specs.length, 0);
      f.ctx.sessionPersistence.stat = async () => undefined;
      f.ctx.subagents.startActivation = async () => {
        throw Object.assign(new Error('private'), { code: 'EACCES' });
      };
      assert.deepEqual((await f.run()).outcome, {
        kind: 'failed',
        code: runErrors.permissionDenied,
      });
      assert.ok(f.drained());
    },
  );

  test(mode + ' separates user cancellation, provider stops and loss of ownership', async (t) => {
    const f = lifecycle(mode);
    t.after(() => f.supervisor.close());
    for (const [reason, code] of [
      ['aborted', runErrors.backendAborted],
      ['refusal', runErrors.refused],
      ['max-tokens', runErrors.maxTokens],
      ['error', runErrors.modelFailed],
    ]) {
      f.controls.stopReason = reason;
      const r = await f.run();
      assert.deepEqual(r.outcome, { kind: 'failed', code });
      assert.equal(r.stopReason, reason);
    }
    f.controls.stopReason = 'completed';
    const cancel = new AbortController();
    f.controls.dispose = async () => cancel.abort();
    assert.deepEqual((await f.run('task', cancel.signal)).outcome, { kind: 'cancelled' });
    f.controls.dispose = async () => {
      f.workspace.sessionIds.length = 0;
    };
    assert.deepEqual(await f.run(), {
      outcome: { kind: 'failed', code: agentErrors.scope },
      cleanup: 'confirmed',
    });
    assert.ok(f.drained());
    assert.equal(f.runner.available, 1);
  });

  test(mode + ' discards candidates on failed disposal and quarantines the slot', async () => {
    const f = lifecycle(mode);
    f.controls.dispose = async () => {
      throw new Error('not drained');
    };
    assert.deepEqual(await f.run(), {
      outcome: { kind: 'failed', code: agentErrors.cleanup },
      cleanup: 'unknown',
    });
    assert.ok(f.drained());
    assert.equal(f.runner.available, 0);
    await assert.rejects(f.supervisor.close(), /AGENT_CLEANUP_UNCONFIRMED/);
  });
}

test('local provider is checked again after resolving the model', async (t) => {
  const f = lifecycle('spawn');
  t.after(() => f.supervisor.close());
  f.models.options = async () => {
    const current = f.providers.get('spawn');
    assert.ok(current);
    f.providers.set('spawn', { ...current });
    return { provider: 'demo', model: 'test', reasoningEffort: undefined };
  };
  assert.deepEqual((await f.run()).outcome, { kind: 'failed', code: runErrors.providerChanged });
  assert.equal(f.specs.length, 0);
  assert.ok(f.drained());
});

test('provider replacement during parent setup never dispatches to the replacement', async (t) => {
  const f = fixture();
  t.after(() => f.supervisor.close());
  f.ctx.sessionPersistence.stat = async () => {
    f.providers.set('codex', { ...provider });
    return undefined;
  };
  const r = await f.external.runOnce(f.workspace, call, context());
  assert.deepEqual(r.outcome, { kind: 'failed', code: runErrors.providerChanged });
  assert.deepEqual(f.events, ['parent', 'release']);
  assert.equal(f.specs.length, 0);
  assert.equal(f.listeners.size, 0);
});

test('partial answers are withheld, only explicit diagnostics expose scrubbed detail', async (t) => {
  const f = fixture();
  t.after(() => f.supervisor.close());
  let result: Awaited<Activation['result']> = {
    ...answer,
    stopReason: 'refusal',
    diagnostic: 'ACP refused. token=private',
  };
  f.ctx.subagents.startActivation = async () => ({
    childId,
    result: Promise.resolve(result),
    async dispose() {},
  });
  const plain = await f.external.runOnce(f.workspace, call, context());
  assert.deepEqual(plain.outcome, { kind: 'failed', code: runErrors.refused });
  assert.equal(plain.stopReason, 'refusal');
  assert.equal(plain.detail, undefined);
  const probe = await f.external.probe(f.workspace, 'acp', context());
  assert.ok(probe.outcome.kind === 'failed' && 'detail' in probe);
  assert.equal(probe.detail, 'ACP refused. [redacted]');
  assert.doesNotMatch(JSON.stringify(probe), /private|answer/);
  result = { ...answer, stopReason: 'aborted' };
  assert.deepEqual((await f.external.runOnce(f.workspace, call, context())).outcome, {
    kind: 'failed',
    code: runErrors.backendAborted,
  });
  result = { ...answer, diagnostic: '文'.repeat(90000) };
  assert.deepEqual((await f.external.runOnce(f.workspace, call, context())).outcome, {
    kind: 'failed',
    code: runErrors.outputLimit,
  });
  result = { ...answer, output: [] };
  assert.deepEqual((await f.external.runOnce(f.workspace, call, context())).outcome, {
    kind: 'failed',
    code: runErrors.emptyResult,
  });
});

test('parent disposal drains late startup before local work can reclaim the shared slot', async (t) => {
  const f = fixture();
  t.after(() => f.supervisor.close());
  const starting = gate<AbortSignal>();
  const publish = gate();
  const disposing = gate();
  const release = gate();
  f.ctx.subagents.startActivation = async (spec) => {
    starting.resolve(spec.signal);
    await publish.promise;
    return {
      childId,
      result: Promise.resolve(answer),
      async dispose() {
        disposing.resolve();
        await release.promise;
      },
    };
  };
  const pending = f.external.runOnce(f.workspace, call, context());
  const signal = await starting.promise;
  for (const listener of f.listeners) listener({ agent: f.parent });
  assert.equal(signal.aborted, true);
  publish.resolve();
  await disposing.promise;
  assert.equal(f.runner.available, 0);
  const local = await f.supervisor.runOnce(
    f.workspace,
    { label: 'test', prompt: 'x', tools: [] },
    context(),
  );
  assert.deepEqual(local.outcome, { kind: 'failed', code: runErrors.busy });
  assert.deepEqual(f.events, ['parent']);
  release.resolve();
  assert.deepEqual(await pending, {
    outcome: { kind: 'failed', code: agentErrors.scope },
    cleanup: 'confirmed',
  });
  assert.equal(f.runner.available, 1);
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.events, ['parent', 'release']);
});

test('DSH admission failures are classified without falling back or retrying', async (t) => {
  const f = fixture();
  t.after(() => f.supervisor.close());
  for (const [code, expected] of [
    ['NO_PROVIDER', agentErrors.unavailable],
    ['UNSUPPORTED_CAPABILITY', runErrors.policyDenied],
    ['ACTIVATION_LIMIT_REACHED', runErrors.startTemporary],
    ['PROVIDER_CHANGED', runErrors.providerChanged],
    ['EACCES', runErrors.permissionDenied],
    ['INVALID_CWD', agentErrors.parent],
    ['DRAINING', runErrors.closed],
    ['UNKNOWN', runErrors.startFailed],
  ]) {
    let starts = 0;
    f.ctx.subagents.startActivation = async () => {
      starts++;
      throw Object.assign(new Error('private'), { code });
    };
    const receipt = await f.external.runOnce(f.workspace, call, context());
    assert.deepEqual(receipt.outcome, { kind: 'failed', code: expected });
    assert.equal(receipt.detail, undefined);
    assert.equal(starts, 1);
    assert.equal(f.listeners.size, 0);
  }
});

test('an execution deadline disposes the published handle before reporting timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.supervisor.close());
  const entered = gate();
  const result = gate<typeof answer>();
  let disposed = false;
  f.ctx.subagents.startActivation = async () => ({
    childId,
    result: result.promise,
    async dispose() {
      disposed = true;
      result.resolve(answer);
    },
  });
  const pending = f.external.runOnce(f.workspace, call, {
    ...context(),
    onActivity: (phase) => {
      if (phase === 'executing') entered.resolve();
    },
  });
  await entered.promise;
  t.mock.timers.tick(10001);
  const receipt = await pending;
  assert.equal(disposed, true);
  assert.deepEqual(receipt.outcome, { kind: 'failed', code: runErrors.executionTimeout });
  assert.equal(f.runner.available, 1);
});

test('only a registered test recipe can delegate a real Worker grant', { timeout: 20000 }, () =>
  workerTest(async (native) => {
    const finished = gate();
    const recipe: Recipe = {
      delegate: 'claude-code',
      maxRuns: 1,
      plan: (_w, ref) => ({ inputs: [ref], reduce: false }),
      prepare: (_w, grant) => ({ label: 'test', prompt: grant.inputs[0] }),
      accept: (_w, _g, candidate) => candidate === 'answer',
    };
    const f = fixture(
      {
        async agentJobs(body, signal) {
          const reply = await native.agentJobs(body, signal);
          if (JSON.stringify(body).includes('"op":"finish"')) finished.resolve();
          return reply;
        },
      },
      new Map([['external.fixture.v1', recipe]]),
    );
    try {
      const signal = AbortSignal.timeout(10000);
      const cmd = {
        operation: 'startAgentJob' as const,
        workspaceId: f.workspace.id,
        key: 'fixture',
        recipe: 'external.fixture.v1',
        inputRef: 'fixture-input',
      };
      assert.throws(() => parseCommand({ ...cmd, provider: 'acp' }));
      const job = parseJob(await agentOperation(native, f.supervisor, f.workspace, cmd, signal));
      await finished.promise;
      const end = parseJob(
        await agentOperation(
          native,
          f.supervisor,
          f.workspace,
          {
            operation: 'getAgentJob',
            workspaceId: f.workspace.id,
            id: job.id,
            after: 0,
          },
          signal,
        ),
      );
      assert.equal(end.status, 'succeeded');
      assert.equal(end.result, 'answer');
      assert.equal(f.specs.length, 1);
      assert.equal(f.specs[0].provider, 'claude-code');
      assert.equal(f.specs[0].prompt[0].text, cmd.inputRef);
      const phases = end.events.map((e) => e.phase);
      for (const phase of ['starting', 'executing', 'cleaning']) assert.ok(phases.includes(phase));
    } finally {
      await f.supervisor.close();
    }
  }),
);
