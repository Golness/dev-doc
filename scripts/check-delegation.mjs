/** Optional, offline integration check against a built DSH checkout. No model or credentials. */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { createDelegationBackend } from '../lib/host.js';
import { offlineModel } from './fixtures/delegation-model.mjs';

const packages = resolve(process.argv[2] ?? '../deepseek-harness', 'packages');
const fromDSH = createRequire(join(packages, 'subagent/subagent/package.json'));
const load = (path) => import(pathToFileURL(join(packages, path, 'lib/index.js')).href);
const { Context } = await import(pathToFileURL(fromDSH.resolve('@deepseek-ai/cordis')).href);
const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load(
  'test-support/agent-loop-testkit',
);
const { default: Subagents } = await load('subagent/subagent');
const { default: LocalSubprocess } = await load('subprocess/subprocess-local');
const acp = await load('subagent/subagent-acp');
const server = join(packages, 'subagent/subagent-acp/tests/mock-acp-server.ts');
const file = resolve('.cache/tests/delegation-check.mjs');
await build({
  stdin: {
    contents: [
      "export { Supervisor } from './src/host/execution/supervisor';",
      "export { AgentRunner } from './src/host/execution/runner';",
      "export { AgentModels } from './src/host/execution/models';",
      "export { parentId } from './src/host/execution/parents';",
      "export { createScopedDelegationProvider } from './src/host/delegation/bridge';",
      "export { documents } from './src/host/execution/resources';",
      "export { SkillManager } from './src/host/skills/manager';",
      "export { SkillStore } from './src/host/skills/store';",
      "export { PromptSkills } from './src/host/execution/skills';",
    ].join('\n'),
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  loader: { '.jsonc': 'text' },
  outfile: file,
});
const {
  Supervisor,
  AgentRunner,
  AgentModels,
  parentId,
  createScopedDelegationProvider,
  documents,
  PromptSkills,
  SkillManager,
  SkillStore,
} = await import(pathToFileURL(file).href);
const ctx = new Context();
const path = await mkdtemp(join(tmpdir(), 'devdoc-delegation-'));
try {
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true });
  const loop = await mountAgentLoopTestHarness(ctx);
  await ctx.plugin(Subagents);
  await ctx.plugin(LocalSubprocess);
  await ctx.plugin(await load('subagent/subagent-codex'));
  await ctx.plugin(await load('subagent/subagent-claude-code'));
  const workspace = { id: 'check', path, title: 'ACP', sessionIds: [] };
  const id = parentId(workspace);
  workspace.sessionIds.push(id);
  const parent = await loop.create(id, { provider: 'mock', model: 'mock' }, { cwd: path });
  const services = {
    agents: ctx.agents,
    subagents: ctx.subagents,
    workspaceRegistry: {
      list: () => [
        {
          id: workspace.id,
          title: workspace.title,
          sessionIds: workspace.sessionIds,
          defaultEnvironmentId: 'main',
        },
      ],
      environments: { mainDirectory: () => path },
    },
    on: ctx.on.bind(ctx),
  };
  const config = { delegationBackends: [] };
  const supervisor = new Supervisor(
    services,
    {},
    new AgentRunner(1),
    new Map(),
    new AgentModels({}),
    config,
  );
  const { delegations } = supervisor;
  const install = (env, providerName = 'acp') =>
    ctx.plugin(acp, {
      providerName,
      command: process.execPath,
      args: ['--experimental-strip-types', server],
      permission: 'reject',
      env,
    });
  const call = { provider: 'acp', label: 'Offline test', prompt: 'Report the test directory.' };
  const run = (onActivity) =>
    delegations.runOnce(workspace, call, {
      signal: AbortSignal.timeout(20000),
      deadlineMs: Date.now() + 20000,
      onActivity,
    });
  try {
    const first = await install({ MOCK_ECHO_CWD: '1' });
    assert.deepEqual(delegations.providers(), [
      { provider: 'codex', label: 'Codex', capabilities: [], status: 'available' },
      { provider: 'claude-code', label: 'Claude Code', capabilities: [], status: 'available' },
      { provider: 'acp', label: 'ACP', capabilities: [], status: 'available' },
    ]);
    const phases = [];
    const result = await run((phase) => phases.push(phase));
    assert.deepEqual(result.outcome, { kind: 'completed', candidate: path + '\n' + path });
    assert.equal(result.cleanup, 'confirmed');
    assert.deepEqual(phases, ['starting', 'executing', 'cleaning']);
    const probe = await delegations.probe(workspace, 'acp', {
      signal: AbortSignal.timeout(20000),
      deadlineMs: Date.now() + 20000,
    });
    assert.equal(probe.cleanup, 'confirmed');
    assert.deepEqual(probe.outcome, { kind: 'completed', reply: path + '\n' + path });
    await first.dispose();
    assert.equal(delegations.providers().find((item) => item.provider === 'acp').status, 'missing');

    const alias = { provider: 'acp-team', label: 'Team ACP' };
    const team = await install({ MOCK_ECHO_CWD: '1' }, alias.provider);
    assert.equal(delegations.providers().length, 3);
    config.delegationBackends = [alias];
    assert.deepEqual(delegations.providers().at(-1), {
      ...alias,
      status: 'available',
      capabilities: [],
    });
    const custom = await delegations.probe(workspace, alias.provider, {
      signal: AbortSignal.timeout(20000),
      deadlineMs: Date.now() + 20000,
    });
    assert.deepEqual(custom.outcome, probe.outcome);
    assert.equal(custom.cleanup, 'confirmed');
    await team.dispose();
    assert.equal(delegations.providers().at(-1).status, 'missing');
    // A separate DSH provider opts into per-activation tools. Stock ACP stays text-only.
    const scoped = createScopedDelegationProvider(alias.provider, async (request, session) => {
      assert.ok(session?.skill);
      assert.equal(request.parent, parent);
      assert.doesNotMatch(JSON.stringify(request.prompt), /offline snapshot|Offline instructions/);
      const child = fork(resolve('scripts/fixtures/delegation-child.mjs'), [], {
        cwd: path,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        env: {},
      });
      const exited = once(child, 'exit');
      const result = (async () => {
        const receive = async () => {
          const [message] = await once(child, 'message', { signal: session.signal });
          return message;
        };
        const pending = receive();
        child.send({ tools: session.tools, instructions: session.skill.content[0].text });
        const { name, input } = await pending;
        session.confirmSkill(session.skill.id);
        const value = await session.invoke(name, input);
        const final = receive();
        child.send({ value });
        const { text } = await final;
        assert.equal(typeof text, 'string');
        session.model('generating', text.length);
        session.usage(9);
        return { stopReason: 'completed', output: [{ type: 'text', text }] };
      })();
      return {
        id: 'offline-scoped-child',
        result,
        async dispose() {
          if (child.exitCode === null) child.kill();
          await exited;
        },
      };
    });
    const unregister = ctx.subagents.registerProvider(scoped);
    const skills = new PromptSkills();
    let detach;
    skills.attach({
      effect(setup) {
        detach = setup();
      },
      skills: {
        list: async () => [{ name: 'fixture', invocation: { userInvocable: true } }],
        get: async (name) => ({
          name,
          invocation: { userInvocable: true },
          content: 'Offline instructions',
        }),
      },
    });
    const draft = documents(new Map([['draft/test.md', 'offline snapshot']]));
    const observed = [];
    const receipt = await delegations.runPrompt(
      workspace,
      alias.provider,
      {
        label: 'Scoped check',
        template: 'Read {path}',
        outboundFields: ['path'],
        requires: ['text', 'workspaceCwd', 'readers', 'toolGuard', 'skill'],
      },
      { path: 'draft/test.md' },
      {
        signal: AbortSignal.timeout(15000),
        deadlineMs: Date.now() + 15000,
        onModel: (stage, n) => observed.push([stage, n]),
      },
      {
        grant: { readers: ['devdoc_read'], skill: 'fixture' },
        readers: [draft.reader],
        skills,
        onUsage: (n) => observed.push(['usage', n]),
      },
    );
    assert.deepEqual(receipt, {
      outcome: { kind: 'completed', candidate: 'Read offline snapshot' },
      cleanup: 'confirmed',
      skillConfirmed: true,
    });
    assert.deepEqual(observed, [
      ['generating', 21],
      ['usage', 9],
    ]);
    assert.equal(draft.complete(), true);
    assert.equal(ctx.subagents.capacityOf(parent).running, 0);
    await unregister();
    // Exercise the opt-in facade with a synthetic template and isolated data only.
    const records = new Map();
    let revision = 0,
      document = null;
    const store = new SkillStore(
      async ({ update }) => {
        if (update) {
          assert.equal(update.expected, revision++);
          document = update.document;
        }
        return { kind: 'skillSettings', revision, document, conflict: false };
      },
      {
        readRecord: async (k) => records.get(k),
        modifyRecord: async (k, mutate) => records.set(k, await mutate(records.get(k))),
      },
    );
    const manager = new SkillManager(
      store,
      async () => [],
      async () => undefined,
    );
    skills.manage(manager, () => workspace);
    const read = { action: 'read', name: 'trace-diagnose', source: 'bundled', environment: 'TEST' };
    const detail = await manager.action(workspace, read, AbortSignal.timeout(5000));
    await manager.action(
      workspace,
      {
        action: 'save',
        edit: {
          ...detail,
          values: {
            AI_TEST_ES_URL: 'https://test.example.invalid',
            AI_TEST_ES_INDEX: 'fixture-test',
          },
          secrets: { ES_AUTH: { action: 'replace', parts: ['fixture-user', 'fixture-password'] } },
        },
      },
      AbortSignal.timeout(5000),
    );
    config.prompts = {
      writing: {
        template: 'Read {path} for {docTypeName}. {instruction}',
        skill: 'trace-diagnose',
      },
    };
    config.promptExecutions = { writing: { mode: 'delegation', provider: alias.provider } };
    const executor = supervisor.promptExecutor(skills, {
      writing: {
        providers: [alias.provider],
        fields: ['path', 'docTypeName', 'instruction'],
        readers: ['devdoc_read'],
        tools: ['devdoc_echo'],
        skills: ['trace-diagnose'],
      },
    });
    const cases = [['claude-code'], ['acp']];
    if (process.argv[3]) cases.push(['claude-code', resolve(process.argv[3])]);
    for (const [kind, executable] of cases) {
      console.log(
        'Checking ' + kind + (executable ? ' CLI with local model' : ' offline transport'),
      );
      const model = executable && (await offlineModel(kind, executable, path));
      let dispose;
      try {
        const backend = createDelegationBackend(alias.provider, ctx.subprocess, {
          kind,
          isolated: true,
          sharedSkillPaths: false,
          ...(kind === 'acp' ? { configure: () => ({}) } : {}),
          ...(model?.launch ?? {
            argv: [process.execPath, resolve('scripts/fixtures/delegation-backend.mjs'), kind],
            env: { FIXTURE_CASE: 'managed-read', AI_PROD_ES_PASSWORD: 'stale' },
          }),
        });
        dispose = ctx.subagents.registerProvider(backend);
        const snapshot = documents(new Map([['draft/test.md', 'offline snapshot']]));
        const progress = [];
        const execution = await executor
          .run(
            'writing',
            { docTypeName: 'fixture', instruction: 'Check the snapshot.' },
            {
              workspace,
              skillEnvironment: 'TEST',
              label: 'Native protocol check',
              signal: AbortSignal.timeout(15000),
              executionMs: 15000,
              report: (event) => progress.push([event.phase, event.output]),
              requireSkill: true,
              requireDocumentRead: true,
              documents: snapshot,
              tools: [
                {
                  name: 'devdoc_echo',
                  description: 'Echo fixture',
                  parameters: { type: 'object' },
                  execute: async (raw) => raw.text,
                },
              ],
              onUsage: (n) => progress.push(['usage', n]),
            },
          )
          .catch((error) => {
            model?.verify();
            throw error;
          });
        model?.verify();
        const latest = (await manager.action(workspace, read, AbortSignal.timeout(5000))).latest;
        assert.equal(latest.method, 'copy');
        assert.equal(latest.outcome, 'completed');
        const { access } = await import('node:fs/promises');
        await assert.rejects(access(latest.path));
        assert.deepEqual(
          execution,
          { content: receipt.outcome.candidate, missingSkill: null },
          kind,
        );
        assert.equal(progress[0][0], 'starting');
        assert.equal(progress.at(-1)[0], 'cleaning');
        assert.ok(progress.some(([stage, count]) => stage === 'usage' && count > 0));
        assert.ok(progress.some(([stage, count]) => stage === 'generating' && count > 0));
        assert.equal(snapshot.complete(), true);
        assert.equal(ctx.subagents.capacityOf(parent).running, 0);
      } finally {
        try {
          await dispose?.();
        } finally {
          await model?.close();
        }
      }
    }
    await detach();
    await install({ MOCK_HANG: '1', MOCK_IGNORE_CANCEL: '1' });
    const executing = Promise.withResolvers();
    const pending = run((phase) => {
      if (phase === 'executing') executing.resolve();
    });
    assert.equal(await Promise.race([executing.promise, pending]), undefined);
    await supervisor.close();
    assert.deepEqual(await pending, { outcome: { kind: 'cancelled' }, cleanup: 'confirmed' });
    assert.equal(ctx.subagents.capacityOf(parent).running, 0);
    assert.equal(ctx.agents.get(id), parent);
    console.log(
      'Verified stock registration and ACP cancellation, plus Claude Code and ACP adapters with offline subprocesses, packaged MCP, scoped tools, Skill, usage and progress.',
    );
  } finally {
    await supervisor.close();
  }
} finally {
  await ctx.fiber.dispose();
  await rm(path, { recursive: true, force: true });
}
