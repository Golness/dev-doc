import { builtin } from '../src/host/skills/directory';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { delegationServices, gate } from './support/delegation';
import { AgentModels } from '../src/host/execution/models';
import { AgentRunner } from '../src/host/execution/runner';
import { Supervisor } from '../src/host/execution/supervisor';
import { documents } from '../src/host/execution/resources';
import { defineTool } from '../src/host/execution/tools';
import type { Subprocess } from '../src/host/contracts';
import { parseExtraBackends } from '../src/shared/delegation';
import { agentErrors, runErrors } from '../src/shared/errors/agent';

const modulePath = resolve(process.env.DEVDOC_PACKAGE_ROOT ?? process.cwd(), 'lib/host.js');
const { createDelegationBackend }: typeof import('../src/host/delegation/backends/provider') =
  await import(pathToFileURL(modulePath).href);
const [alias] = parseExtraBackends([{ provider: 'offline', label: 'Offline' }]);
const argv = [process.execPath, resolve('scripts/fixtures/delegation-backend.mjs')];
const context = () => ({ deadlineMs: Date.now() + 15000, signal: AbortSignal.timeout(15000) });
const grant = {
  tools: ['devdoc_echo'],
  readers: ['devdoc_read'],
  skill: 'fixture',
  allowModelSelection: true,
};

const adapters = ['claude-code', 'acp'] as const;
function fixture(t: TestContext, kind: (typeof adapters)[number], scenario = 'normal') {
  const f = delegationServices();
  const models = new AgentModels({});
  models.options = async (_signal, selection) => ({
    provider: 'p',
    model: selection?.model ?? 'm',
    reasoningEffort: undefined,
  });
  const supervisor = new Supervisor(
    f.ctx,
    { agentJobs: async () => assert.fail('no business jobs') },
    new AgentRunner(1),
    new Map(),
    models,
    { delegationBackends: [alias] },
  );
  t.after(() => supervisor.close());
  let running = 0;
  let started = 0;
  const approved: string[] = [];
  let clientClosed = 0;
  const subprocess: Subprocess = {
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: spec.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      started++;
      running++;
      const done = once(child, 'close').finally(() => running--);
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        done,
        terminate: () => {
          child.kill();
        },
        waitForExit: async () => {
          await done;
          return true;
        },
      };
    },
  };
  const backend = createDelegationBackend(alias.provider, subprocess, {
    kind,
    isolated: true,
    argv: [...argv, kind],
    sharedSkillPaths: scenario !== 'managed',
    env: {
      FIXTURE_CASE: scenario,
      ...(scenario === 'managed' && { AI_PROD_ES_PASSWORD: 'stale' }),
    },
    configure:
      scenario === 'limited' && kind === 'acp'
        ? ({ access }) => {
            assert.equal(access.shell, false);
            assert.equal(access.edits, false);
            return { args: ['--read-only', '--no-shell'] };
          }
        : undefined,
    approve:
      scenario === 'approve'
        ? async (task, operation) => {
            assert.equal(task.cwd, f.workspace.path);
            task.signal.throwIfAborted();
            approved.push(operation);
            return true;
          }
        : undefined,
    openClient:
      scenario === 'approve'
        ? () => ({
            readTextFile: async ({ path }) => {
              assert.equal(path, 'test.md');
              return { content: 'sample' };
            },
            terminal: async (method, params) => {
              assert.equal(method, 'terminal/create');
              assert.equal(params.command, 'example');
              return { terminalId: 'example' };
            },
            close: async () => {
              clientClosed++;
            },
          })
        : undefined,
    routes: [{ provider: 'p', model: 'm', target: 'backend-model' }],
  });
  f.providers.set(alias.provider, backend);
  f.ctx.subagents.startActivation = async (spec) => {
    const { id, ...child } = await backend.start(spec);
    return { ...child, childId: id };
  };
  const draft = documents(new Map([['draft/test.md', 'offline snapshot']]));
  const task = {
    label: 'test',
    prompt: 'Read {path}',
    readers: [draft.reader],
    requireSkill: true,
    skill: {
      id: randomUUID(),
      role: 'user' as const,
      source: { kind: 'skill-invocation' as const, name: 'fixture', form: 'instructions' as const },
      content: [{ type: 'text' as const, text: 'Skill: fixture\n\nOffline instructions' }],
    },
    tools: [
      defineTool(
        { name: 'devdoc_echo', description: 'Echo', parameters: { type: 'object' } },
        (raw) => {
          assert.ok(
            raw && typeof raw === 'object' && 'text' in raw && typeof raw.text === 'string',
          );
          return raw.text;
        },
        async (value) => value,
      ),
    ],
    selection: { provider: 'p', model: 'm' },
  };
  const adapter = supervisor.delegations.scoped(alias.provider, grant);
  return {
    ...f,
    backend,
    task,
    draft,
    adapter,
    subprocess,
    delegations: supervisor.delegations,
    started: () => started,
    approved,
    clientClosed: () => clientClosed,
    running: () => running,
  };
}

for (const kind of adapters) {
  test(
    kind + ' launches the complete managed skill with a per-task environment and no receipt',
    async (t) => {
      const f = fixture(t, kind, 'managed');
      const adapter = f.delegations.scoped(alias.provider, { ...grant, skill: 'trace-diagnose' });
      const receipt = await adapter.runOnce(
        f.workspace,
        {
          ...f.task,
          skill: undefined,
          requireSkill: false,
          skillSetup: async (_, signal) => ({
            directory: await builtin('trace-diagnose', signal),
            workspace: f.workspace.path,
            revision: 1,
            project: '',
            values: { AI_TEST_ES_PASSWORD: 'fixture-password' },
            sensitive: ['AI_TEST_ES_PASSWORD'],
          }),
        },
        context(),
      );
      assert.equal(receipt.outcome.kind, 'completed', JSON.stringify(receipt));
      assert.equal(receipt.cleanup, 'confirmed');
      assert.equal(f.running(), 0);
      assert.equal(f.draft.complete(), true);
    },
  );
  test(
    kind + ' rejects a managed skill outside the selected session before spawning',
    async (t) => {
      const f = fixture(t, kind, 'managed');
      const receipt = await f.adapter.runOnce(
        f.workspace,
        {
          ...f.task,
          skill: undefined,
          requireSkill: false,
          skillSetup: async (_, signal) => ({
            directory: await builtin('asd-ste100', signal),
            workspace: f.workspace.path,
            revision: 1,
            project: '',
            values: {},
            sensitive: [],
          }),
        },
        context(),
      );
      assert.deepEqual(receipt.outcome, { kind: 'failed', code: runErrors.policyDenied });
      assert.equal(f.started(), 0);
    },
  );

  test(kind + ' refuses an unsupported restriction before spawning', async (t) => {
    const f = fixture(t, kind);
    const access = { plugins: false };
    const receipt = await f.adapter.runOnce(f.workspace, { ...f.task, access }, context());
    assert.deepEqual(receipt.outcome, { kind: 'failed', code: runErrors.policyDenied });
    assert.equal(f.started(), 0);
  });
  test(
    kind + ' forwards only this session’s permission request and drains client resources',
    async (t) => {
      const f = fixture(t, kind, 'approve');
      const receipt = await f.adapter.runOnce(f.workspace, f.task, context());
      assert.equal(receipt.outcome.kind, 'completed');
      assert.deepEqual(f.approved, [kind === 'acp' ? 'session/request_permission' : 'Bash']);
      assert.equal(f.clientClosed(), kind === 'acp' ? 1 : 0);
      assert.equal(f.running(), 0);
    },
  );
  test(kind + ' applies per-call switches without disabling unrelated tools', async (t) => {
    const f = fixture(t, kind, 'limited');
    const receipt = await f.adapter.runOnce(
      f.workspace,
      { ...f.task, access: { shell: false, edits: false } },
      context(),
    );
    assert.equal(receipt.outcome.kind, 'completed');
    assert.equal(f.running(), 0);
  });
  test(
    kind + ' uses the packaged transport and only the granted tools, Skill and model',
    async (t) => {
      const f = fixture(t, kind);
      const phases: string[] = [];
      const counts: number[] = [];
      const receipt = await f.adapter.runOnce(
        f.workspace,
        { ...f.task, onUsage: (n) => counts.push(n ?? 0) },
        { ...context(), onModel: (phase) => phases.push(phase) },
      );
      assert.deepEqual(receipt, {
        outcome: { kind: 'completed', candidate: 'Read offline snapshot' },
        skillConfirmed: true,
        cleanup: 'confirmed',
      });
      assert.equal(f.draft.complete(), true);
      assert.deepEqual(phases, ['waiting', 'generating']);
      assert.deepEqual(counts, [9]);
      assert.equal(f.running(), 0);
      assert.equal(f.started(), 1);
    },
  );
  test(
    kind + ' accepts the Host probe without granting resources or public process access',
    async (t) => {
      const f = fixture(t, kind, 'probe');
      await assert.rejects(
        f.backend.start({
          parent: f.parent,
          cwd: f.workspace.path,
          signal: context().signal,
          label: 'bad',
          prompt: [{ type: 'text', text: 'bad' }],
        }),
      );
      assert.equal(f.started(), 0);
      const receipt = await f.delegations.probe(f.workspace, alias.provider, context());
      assert.deepEqual(receipt.outcome, { kind: 'completed', reply: 'probe' });
      assert.equal(f.running(), 0);
    },
  );
  test(
    kind + ' withholds candidates for a missing delivery receipt or mismatched session',
    async (t) => {
      const f = fixture(t, kind, 'wrong');
      const receipt = await f.adapter.runOnce(f.workspace, f.task, context());
      assert.equal(receipt.outcome.kind, 'failed');
      if (kind === 'claude-code')
        assert.deepEqual(receipt.outcome, { kind: 'failed', code: agentErrors.skillUnavailable });
      assert.equal(receipt.cleanup, 'confirmed');
      assert.equal(f.running(), 0);
    },
  );
}
test('no registered tool channel, oversized frame or unmapped selection can silently fall back', async (t) => {
  for (const scenario of ['missing', 'oversize', 'unmapped']) {
    const f = fixture(t, 'acp', scenario);
    if (scenario === 'unmapped') f.task.selection.model = 'different';
    const receipt = await f.adapter.runOnce(f.workspace, f.task, context());
    assert.equal(receipt.outcome.kind, 'failed');
    assert.equal(f.started(), scenario === 'unmapped' ? 0 : 1);
    assert.equal(f.running(), 0);
  }
});
test('MCP cancellation drains a running tool before releasing the child', async (t) => {
  const f = fixture(t, 'acp');
  const abort = new AbortController();
  const invoked = gate();
  const release = gate();
  const revoked = gate();
  f.task.tools[0] = {
    ...f.task.tools[0],
    execute: async (_raw, signal) => {
      signal.addEventListener('abort', () => revoked.resolve(), { once: true });
      invoked.resolve();
      await release.promise;
      return 'late';
    },
  };
  let finished = false;
  const pending = f.adapter
    .runOnce(f.workspace, f.task, { ...context(), signal: abort.signal })
    .finally(() => {
      finished = true;
    });
  try {
    assert.equal(await Promise.race([invoked.promise, pending]), undefined);
    abort.abort();
    await revoked.promise;
    assert.equal(finished, false);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await pending, { outcome: { kind: 'cancelled' }, cleanup: 'confirmed' });
  assert.equal(f.running(), 0);
  assert.equal(f.draft.complete(), false);
});
test('deployment cannot replace stock registrations or start through relative commands', (t) => {
  const f = fixture(t, 'acp');
  const config = { kind: 'acp' as const, isolated: true as const, argv };
  assert.throws(() => createDelegationBackend('codex', f.subprocess, config));
  assert.throws(() =>
    createDelegationBackend('outside', f.subprocess, { ...config, argv: ['relative'] }),
  );
  assert.throws(() =>
    createDelegationBackend('outside', f.subprocess, {
      ...config,
      routes: [{ provider: 'p', model: 'm', target: '--help' }],
    }),
  );
  assert.equal(f.started(), 0);
});
