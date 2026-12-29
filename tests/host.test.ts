import { parseYunxiaoStatus } from '../src/shared/yunxiao';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HostContext } from '../src/host/contracts';
import type { apply } from '../src/host/index';
import { processService } from './helpers';
import { brandString, type Branded } from '@deepseek-ai/dsh-brand';
import type { WorkspaceId, SessionId } from '../src/shared/dsh-identity';
import { parseConfig, Config } from '../src/host/config';
import { api } from '../src/client/api';
import type { ProbeEvent } from '../src/shared/agentProbe';
import { PROBE_PROMPT } from '../src/host/execution/probeText';
import { delegationServices, provider } from './support/delegation';

const packageRoot = process.env.DEVDOC_PACKAGE_ROOT ?? process.cwd();

test('Host config validates deadlines, defaults and complete replacement before startup', () => {
  assert.deepEqual(parseConfig(undefined), { requestTimeoutMs: 15_000, startupTimeoutMs: 10_000 });
  assert.deepEqual(parseConfig({ requestTimeoutMs: 1000 }), {
    requestTimeoutMs: 1000,
    startupTimeoutMs: 10_000,
  });
  assert.deepEqual(parseConfig({ startupTimeoutMs: 30_000 }), {
    requestTimeoutMs: 15_000,
    startupTimeoutMs: 30_000,
  });
  assert.throws(() => parseConfig({ defaultUsername: '../bad' }), /INVALID_USERNAME/);
  assert.equal(parseConfig({ defaultUsername: '   ' }).defaultUsername, undefined);
  for (const input of [
    null,
    [],
    { requestTimeoutMs: null },
    { requestTimeoutMs: 999 },
    { requestTimeoutMs: 15_001 },
    { startupTimeoutMs: '1000' },
    { startupTimeoutMs: 1000.5 },
    { queue: 999 },
    { delegationProvider: null },
    { delegationProvider: 'spawn' },
    { delegationProvider: { provider: 'codex', command: 'node' } },
  ]) {
    assert.throws(() => parseConfig(input), /INVALID_CONFIG/);
    assert.ok(Config['~standard'].validate(input).issues);
  }
});

test(
  'Host authenticates caller, resolves active session and validates trusted workspace identity',
  { timeout: 60_000 },
  async () => {
    const host: { apply: typeof apply } = await import(
      pathToFileURL(join(packageRoot, 'lib/host.js')).href
    );
    const temp = await mkdtemp(join(tmpdir(), 'devdoc-host-'));
    const workspace = join(temp, 'workspace');
    await mkdir(join(workspace, 'docs/guide'), { recursive: true });
    await writeFile(join(workspace, 'docs/guide/design.md'), '# Design');
    const { service, children } = processService();
    let route: Parameters<HostContext['webServer']['register']>[0] | undefined;
    let disposer: (() => Promise<void>) | undefined;
    const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
    const entry = {};
    let stored: Record<string, unknown> = {};
    let update: ((config: unknown) => void) | undefined;
    let failConfigWrite = false;
    let delayEdit: Promise<void> | undefined;
    let editEntered: (() => void) | undefined;
    let credential: unknown;
    const services = delegationServices('workspace-a', workspace);
    const agents: { attach?: () => void; detach?: () => Promise<void> } = {};
    services.ctx.effect = (setup) => {
      agents.detach = setup();
    };
    const ctx: HostContext = {
      inject(names, setup) {
        if (names[0] === 'subagents')
          agents.attach = () => Reflect.apply(setup, undefined, [services.ctx]);
        if (names[0] === 'modelController') {
          const scope: import('../src/host/execution/models').ModelScope = {
            effect() {},
            modelController: {
              async catalog() {
                return {
                  default: { provider: 'p', model: 'id' },
                  groups: [
                    {
                      id: 'p',
                      name: 'Provider',
                      models: [
                        {
                          id: 'id',
                          name: 'Model',
                          reasoning: { efforts: [{ id: 'high', name: 'High' }] },
                        },
                      ],
                    },
                  ],
                  failures: [{ message: 'sensitive provider error' }],
                };
              },
            },
          };
          Reflect.apply(setup, undefined, [scope]);
        }
      },
      credentials: {
        readRecord: async () => credential,
        modifyRecord: async (key, update) => {
          assert.equal(key, 'dev-doc/yunxiao');
          credential = await update(credential);
          return credential;
        },
      },
      fiber: { entry },
      on(event, listener) {
        assert.equal(event, 'internal/update');
        update = listener;
        return () => {
          update = undefined;
        };
      },
      configEditor: {
        async edit(target, change) {
          assert.equal(target, entry, 'Only the owning entry may be edited');
          editEntered?.();
          if (delayEdit) await delayEdit;
          const candidate = change(stored, {});
          if (failConfigWrite) throw new Error('disk failure');
          stored = candidate;
          update?.(candidate);
        },
      },
      effect(setup) {
        disposer = setup();
      },
      subprocess: service,
      get: () => ({ dir: temp }),
      workspaceRegistry: {
        environments: { mainDirectory: () => workspace },
        list: () => [
          {
            id: brandString<WorkspaceId>('workspace-a'),
            defaultEnvironmentId: brandString<Branded<'EnvironmentId'>>('main'),
            title: 'Workspace A',
            sessionIds: [brandString<SessionId>('active-session')],
          },
        ],
      },
      webServer: {
        register(value) {
          route = value;
          return () => {
            route = undefined;
          };
        },
      },
    };
    const close = await host.apply(ctx);
    const server = createServer((req, res) => {
      if (route) {
        void route.handler(req, res, peer);
      } else {
        res.writeHead(503);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}/dev-doc/api`;
    const request = (value: unknown, accept = 'application/json') =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: accept },
        body: JSON.stringify(value),
      });
    try {
      assert.equal(route?.auth, 'required');
      const path = join(temp, 'dev-doc/dev-doc.defaults.jsonc');
      const presentation = async () =>
        (await (await request({ operation: 'catalog' })).json()).defaults;
      const original = await presentation();
      const skills = {
        operation: 'skillSettings',
        workspaceId: 'workspace-a',
        request: { action: 'list' },
      };
      const listSkills = await request(skills);
      assert.equal(listSkills.status, 200);
      assert.deepEqual(
        (await listSkills.json()).map((item: { name: string }) => item.name),
        ['asd-ste100', 'development-standards', 'trace-diagnose'],
      );
      const skillRequest = {
        action: 'read',
        name: 'trace-diagnose',
        source: 'bundled',
        environment: 'TEST',
      };
      const selectedSkill = await (await request({ ...skills, request: skillRequest })).json();
      assert.equal(selectedSkill.schema.variables.length, 6);
      assert.equal(selectedSkill.source, 'bundled');
      assert.ok(selectedSkill.files.includes('references/es-investigation.md'));
      assert.equal(
        (await request({ ...skills, request: { ...skillRequest, workspace } })).status,
        400,
      );
      assert.deepEqual(Object.keys(original).sort(), ['documents', 'editor', 'polling', 'ui']);
      await writeFile(
        path,
        '{\n  // 通知时长\n  "ui":{"noticeMs":2300},"agents":{"concurrency":1}}',
      );
      assert.equal((await presentation()).ui.noticeMs, 2300);
      await writeFile(path, '{"ui":{"noticeMs":55}}');
      assert.equal((await presentation()).ui.noticeMs, 2300);
      await rm(path);
      assert.deepEqual(await presentation(), original);
      const defaults = { requestTimeoutMs: 15000, startupTimeoutMs: 10000 };
      const catalog = await (await request({ operation: 'readAgentModels' })).json();
      assert.ok(!JSON.stringify(catalog).includes('sensitive provider error'));
      assert.equal(catalog.models[0].efforts[0].id, 'high');
      const configured = {
        ...defaults,
        subagentModel: { provider: 'p', model: 'id', reasoningEffort: 'high' },
      };
      const saveModel = (settings: object, expected: object) =>
        request({ operation: 'saveSettings', settings, expected });
      assert.equal(
        (
          await saveModel(
            { ...defaults, subagentModel: { ...configured.subagentModel, reasoningEffort: 'bad' } },
            defaults,
          )
        ).status,
        409,
      );
      assert.deepEqual(await (await saveModel(configured, defaults)).json(), configured);
      assert.deepEqual(stored.subagentModel, configured.subagentModel);
      assert.equal((await saveModel(defaults, defaults)).status, 409);
      assert.deepEqual(await (await saveModel(defaults, configured)).json(), defaults);
      assert.equal(stored.subagentModel, undefined);
      const savedConfig = {
        defaultUsername: 'dev',
        requestTimeoutMs: 5000,
        startupTimeoutMs: 20000,
      };
      assert.deepEqual(await (await request({ operation: 'readSettings' })).json(), defaults);
      assert.equal(
        (
          await request({
            operation: 'saveSettings',
            settings: savedConfig,
            expected: defaults,
            entry: 'some-other-plugin',
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request({
            operation: 'saveSettings',
            settings: { requestTimeoutMs: 0, startupTimeoutMs: 20000 },
            expected: defaults,
          })
        ).status,
        400,
      );
      const edited = await request({
        operation: 'saveSettings',
        settings: savedConfig,
        expected: defaults,
      });
      assert.equal(edited.status, 200);
      assert.deepEqual(await edited.json(), savedConfig);
      assert.deepEqual(stored, savedConfig);
      assert.deepEqual(await (await request({ operation: 'readSettings' })).json(), savedConfig);
      const customized = {
        ...savedConfig,
        prompts: {
          writing: { template: 'Use {instruction} for {path}', skill: null },
          applicableRules: {
            template: 'Match {references} with {documents} under {entries}',
            skill: 'reviewer',
          },
        },
      };
      const savePrompt = (settings: object, expected: object) =>
        request({ operation: 'saveSettings', settings, expected });
      assert.deepEqual(await (await savePrompt(customized, savedConfig)).json(), customized);
      assert.deepEqual(await (await request({ operation: 'readSettings' })).json(), customized);
      assert.equal((await savePrompt(savedConfig, savedConfig)).status, 409);
      assert.equal((await savePrompt(savedConfig, customized)).status, 200);
      const writing = {
        operation: 'optimizeWriting',
        workspaceId: 'workspace-a',
        docType: 'design',
        instruction: '',
        content: '# Original',
      };
      assert.equal((await request(writing)).status, 503);
      const streamed = await request(writing, 'application/x-ndjson');
      assert.match(streamed.headers.get('content-type') ?? '', /application\/x-ndjson/);
      assert.deepEqual(JSON.parse(await streamed.text()), {
        phase: 'failed',
        error: 'AGENT_UNAVAILABLE',
      });
      assert.equal(
        (await request({ ...writing, workspaceId: 'unknown' }, 'application/x-ndjson')).status,
        404,
      );
      assert.equal((await request({ ...writing, workspaceId: 'unknown' })).status, 404);
      assert.equal((await request({ ...writing, tools: ['shell'] })).status, 400);
      assert.equal(
        (await request({ operation: 'saveSettings', settings: defaults, expected: defaults }))
          .status,
        409,
      );
      failConfigWrite = true;
      assert.equal(
        (await request({ operation: 'saveSettings', settings: defaults, expected: savedConfig }))
          .status,
        500,
      );
      assert.deepEqual(await (await request({ operation: 'readSettings' })).json(), savedConfig);
      failConfigWrite = false;

      const testCall = {
        operation: 'testSubagent',
        workspaceId: 'workspace-a',
        selection: { provider: 'p', model: 'id', reasoningEffort: 'high' },
      };
      assert.equal((await request({ ...testCall, prompt: 'custom' })).status, 400);
      assert.equal((await request({ ...testCall, sessionId: 'active-session' })).status, 400);
      assert.equal((await request({ ...testCall, tools: ['shell'] })).status, 400);
      assert.equal((await request(testCall)).status, 503);
      const listBackends = { operation: 'readDelegationProviders' };
      const testBackend = {
        operation: 'testDelegation',
        workspaceId: 'workspace-a',
        provider: 'acp',
      };
      assert.equal((await request(listBackends)).status, 503);
      assert.equal((await request(testBackend)).status, 503);
      assert.equal((await request({ ...testBackend, prompt: 'custom' })).status, 400);
      assert.equal((await request({ ...testBackend, workspaceId: 'unknown' })).status, 404);
      assert.ok(agents.attach);
      agents.attach();
      services.providers.delete('claude-code');
      const selected = { ...savedConfig, delegationProvider: 'codex' };
      const perPrompt = {
        ...savedConfig,
        promptExecutions: {
          writing: { mode: 'delegation', provider: 'acp' },
          solution: { mode: 'subagent' },
          applicableRules: { mode: 'delegation', provider: 'codex' },
        },
      };
      for (const invalid of [
        null,
        [],
        { unknown: { mode: 'subagent' } },
        { writing: { mode: 'delegation' } },
        { writing: { mode: 'subagent', provider: 'codex' } },
        { solution: { mode: 'delegation', provider: 'spawn' } },
        { writing: { mode: 'delegation', provider: 'codex', command: 'hidden' } },
        { applicableRules: { mode: 'other' } },
      ])
        assert.equal(
          (await savePrompt({ ...savedConfig, promptExecutions: invalid }, savedConfig)).status,
          400,
        );
      for (const provider of ['claude-code', 'not-approved']) {
        assert.equal(
          (
            await savePrompt(
              { ...savedConfig, promptExecutions: { writing: { mode: 'delegation', provider } } },
              savedConfig,
            )
          ).status,
          409,
        );
      }
      assert.deepEqual(await (await savePrompt(perPrompt, savedConfig)).json(), perPrompt);
      assert.deepEqual(await (await request({ operation: 'readSettings' })).json(), perPrompt);
      assert.equal((await savePrompt(savedConfig, savedConfig)).status, 409);
      services.providers.delete('acp');
      const retained = { ...perPrompt, prompts: customized.prompts };
      assert.deepEqual(await (await savePrompt(retained, perPrompt)).json(), retained);
      assert.deepEqual(await (await savePrompt(savedConfig, retained)).json(), savedConfig);
      services.providers.set('acp', provider);
      assert.equal(services.specs.length, 0);
      assert.equal(
        (await saveModel({ ...savedConfig, delegationProvider: 'claude-code' }, savedConfig))
          .status,
        409,
      );
      assert.deepEqual(await (await saveModel(selected, savedConfig)).json(), selected);
      assert.deepEqual(await (await request({ operation: 'readSettings' })).json(), selected);
      assert.equal((await saveModel(savedConfig, savedConfig)).status, 409);
      assert.equal(services.specs.length, 0);
      const start = services.ctx.subagents.startActivation;
      let finishCleanup!: () => void;
      const pending = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      services.ctx.subagents.startActivation = async (spec) => {
        const child = await start(spec);
        return {
          ...child,
          dispose: async () => {
            await pending;
            await child.dispose();
          },
        };
      };
      const directFetch = globalThis.fetch;
      const frames: ProbeEvent[] = [];
      try {
        // Resolve the Client's same-origin requests against the mounted plugin.
        globalThis.fetch = (input, init) =>
          directFetch(input === '/dev-doc/api' ? url : input, init);
        const signal = AbortSignal.timeout(5000);
        assert.deepEqual(await api.delegationProviders(signal), [
          { provider: 'codex', label: 'Codex', capabilities: [], status: 'available' },
          { provider: 'claude-code', label: 'Claude Code', capabilities: [], status: 'missing' },
          { provider: 'acp', label: 'ACP', capabilities: [], status: 'available' },
        ]);
        const input = { workspaceId: 'workspace-a', provider: 'acp' } as const;
        for await (const event of api.testDelegation(input, signal)) {
          frames.push(event);
          if (event.phase === 'cleaning') {
            assert.equal((await request(testCall)).status, 429);
            finishCleanup();
          }
        }
      } finally {
        finishCleanup();
        globalThis.fetch = directFetch;
      }
      assert.deepEqual(
        frames.map((frame) => frame.phase),
        ['starting', 'executing', 'cleaning', 'completed'],
      );
      assert.equal(frames[3].phase === 'completed' && frames[3].reply, 'answer');
      assert.deepEqual(services.events, ['parent', 'dispose', 'release']);
      assert.equal(services.specs.length, 1);
      assert.equal(services.specs[0].provider, 'acp');
      assert.deepEqual(services.specs[0].prompt, [{ type: 'text', text: PROBE_PROMPT }]);
      assert.deepEqual(stored, selected, 'Testing an unsaved backend leaves settings untouched');
      const alias = { provider: 'acp-team', label: 'Team ACP' };
      services.providers.set(alias.provider, provider);
      const probeAlias = { ...testBackend, provider: alias.provider };
      const custom = { ...selected, delegationProvider: alias.provider };
      assert.equal((await request(probeAlias)).status, 400);
      assert.equal((await saveModel(custom, selected)).status, 409);
      assert.equal(
        (await saveModel({ ...custom, delegationBackends: [alias] }, selected)).status,
        400,
      );
      stored = { ...selected, delegationBackends: [alias] };
      update?.(stored);
      assert.deepEqual((await (await request(listBackends)).json()).at(-1), {
        ...alias,
        status: 'available',
        capabilities: [],
      });
      assert.deepEqual(await (await saveModel(custom, selected)).json(), custom);
      assert.deepEqual(stored, { ...custom, delegationBackends: [alias] });
      const aliasPrompt = {
        ...custom,
        promptExecutions: { solution: { mode: 'delegation', provider: alias.provider } },
      };
      assert.deepEqual(await (await savePrompt(aliasPrompt, custom)).json(), aliasPrompt);
      assert.deepEqual(await (await savePrompt(custom, aliasPrompt)).json(), custom);
      const aliasResponse = await request(probeAlias);
      assert.equal(aliasResponse.status, 200);
      assert.match(await aliasResponse.text(), /"phase":"completed"/);
      assert.equal(services.specs.at(-1)?.provider, alias.provider);
      stored = custom;
      update?.(stored);
      assert.equal((await request(probeAlias)).status, 400);
      assert.deepEqual(await (await saveModel(selected, custom)).json(), selected);
      await agents.detach?.();
      const changed = { ...selected, requestTimeoutMs: 3250 };
      assert.deepEqual(await (await saveModel(changed, selected)).json(), changed);
      assert.deepEqual(await (await saveModel(savedConfig, changed)).json(), savedConfig);
      assert.deepEqual(stored, savedConfig);
      assert.equal(
        (await (await request({ operation: 'catalog', sessionId: 'active-session' })).json())
          .currentWorkspaceId,
        'workspace-a',
      );
      assert.equal(
        (await (await request({ operation: 'catalog', sessionId: 'other' })).json())
          .currentWorkspaceId,
        null,
      );
      const snapshot = await (
        await request({ operation: 'inspect', workspaceId: 'workspace-a' })
      ).json();
      assert.equal(snapshot.directories[0].name, 'guide');
      const write = {
        operation: 'writeFile',
        expectedProjectPath: 'docs',
        workspaceId: 'workspace-a',
        directory: 'guide',
        path: 'design.md',
        text: '# Changed\n',
        expectedText: '# Design',
      };
      assert.equal((await request(write)).status, 200);
      const read = {
        operation: 'readFile',
        expectedProjectPath: 'docs',
        workspaceId: 'workspace-a',
        directory: 'guide',
        path: 'design.md',
      };
      assert.equal((await (await request(read)).json()).text, '# Changed\n');
      const entry = (path: string, change: Record<string, string>) =>
        request({ ...read, operation: 'changeEntry', path, change });
      assert.equal((await entry('notes', { action: 'createFolder' })).status, 200);
      const list = await (
        await request({ operation: 'listFiles', workspaceId: 'workspace-a', directory: 'guide' })
      ).json();
      assert.ok(
        list.files.some(
          (item: { path: string; folder?: boolean }) => item.path === 'notes' && item.folder,
        ),
      );
      assert.equal((await entry('notes/test.md', { action: 'createFile' })).status, 200);
      assert.notEqual((await entry('notes', { action: 'deleteFolder' })).status, 200);
      assert.notEqual(
        (await entry('notes/test.md', { action: 'renameFile', name: '../escape.md', expected: '' }))
          .status,
        200,
      );
      assert.equal(
        (await entry('notes/test.md', { action: 'renameFile', name: 'safe.md', expected: '' }))
          .status,
        200,
      );
      assert.notEqual(
        (await entry('notes/safe.md', { action: 'deleteFile', expected: 'stale' })).status,
        200,
      );
      assert.equal(
        (await entry('notes/safe.md', { action: 'deleteFile', expected: '' })).status,
        200,
      );
      assert.equal((await entry('notes', { action: 'deleteFolder' })).status, 200);
      for (const path of [
        '../escape.md',
        '评论.md',
        'demo-技术方案.md',
        '云效原始数据.json',
        'assets/notes.txt',
      ]) {
        assert.notEqual((await entry(path, { action: 'createFile' })).status, 200);
      }
      const recovery = join(workspace, 'docs/guide/.design.md.devdoc-recovery.json');
      await assert.rejects(readFile(recovery), { code: 'ENOENT' });
      await writeFile(
        recovery,
        JSON.stringify({
          version: 1,
          path: 'design.md',
          original: '# Design',
          candidate: '# Changed\n',
        }),
      );
      const blocked = await request({ ...write, expectedText: '# Changed\n', text: 'later' });
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).error, 'FILE_RECOVERY_REQUIRED');
      assert.equal(await readFile(join(workspace, 'docs/guide/design.md'), 'utf8'), '# Changed\n');
      await rm(recovery);
      assert.equal((await request({ ...write, text: 'stale' })).status, 409);
      assert.equal((await (await request(read)).json()).text, '# Changed\n');
      assert.equal((await request({ ...write, path: '../outside.md' })).status, 400);
      assert.equal((await request({ ...write, workspaceId: 'unregistered' })).status, 404);
      // Identical content must not let a stale editor write into a newly configured root.
      await mkdir(join(workspace, 'manuals/guide'), { recursive: true });
      await writeFile(join(workspace, 'manuals/guide/design.md'), '# Changed\n');
      assert.equal(
        (
          await request({
            operation: 'setProjectPath',
            workspaceId: 'workspace-a',
            projectPath: 'manuals',
          })
        ).status,
        200,
      );
      const stale = { ...write, expectedText: '# Changed\n', text: 'wrong target' };
      assert.equal((await request(stale)).status, 409);
      assert.equal((await request(read)).status, 409);
      for (const project of ['docs', 'manuals']) {
        assert.equal(
          await readFile(join(workspace, project, 'guide/design.md'), 'utf8'),
          '# Changed\n',
        );
      }
      assert.equal((await request({ ...stale, expectedProjectPath: 'manuals' })).status, 200);
      assert.equal((await request({ ...stale, expectedProjectPath: undefined })).status, 400);
      assert.equal(
        (
          await request({
            operation: 'setProjectPath',
            workspaceId: 'workspace-a',
            projectPath: 'docs',
          })
        ).status,
        200,
      );
      const context = await (
        await request({ operation: 'creationContext', workspaceId: 'workspace-a' })
      ).json();
      assert.equal(context.kind, 'context');
      assert.equal(context.repository, false);
      assert.equal(context.developer, savedConfig.defaultUsername);
      assert.equal(context.identity, null);
      const creation = { operation: 'creationContext', workspaceId: 'workspace-a' };
      const cleared = { ...savedConfig, defaultUsername: '   ' };
      assert.equal(
        (await request({ operation: 'saveSettings', settings: cleared, expected: savedConfig }))
          .status,
        200,
      );
      assert.equal((await (await request(creation)).json()).developer, '');
      assert.equal(
        (await request({ operation: 'saveSettings', settings: savedConfig, expected: cleared }))
          .status,
        200,
      );
      assert.equal((await (await request(creation)).json()).developer, 'dev');
      const input = {
        developer: 'alice',
        date: '2026-12-14',
        title: 'host-created',
        createBranch: false,
        branchKind: 'feature',
        expectedBranch: null,
        expectedHead: null,
        expectedProjectPath: 'docs',
      };
      assert.equal(
        (await request({ operation: 'createDirectory', workspaceId: 'workspace-a', input })).status,
        200,
      );
      assert.equal(
        (await request({ operation: 'createDirectory', workspaceId: 'workspace-a', input })).status,
        409,
      );
      assert.equal(
        (await request({ operation: 'inspect', workspaceId: 'not-registered' })).status,
        404,
      );
      assert.equal(
        (await request({ operation: 'inspect', workspaceId: 'workspace-a', workspace: 'C:/other' }))
          .status,
        400,
      );
      assert.equal((await fetch(url)).status, 405);
      assert.equal(
        (
          await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{',
          })
        ).status,
        400,
      );
      const files = await (
        await request({ operation: 'listFiles', workspaceId: 'workspace-a', directory: 'guide' })
      ).json();
      assert.equal(files.files[0].path, 'design.md');
      const file = await (
        await request({
          operation: 'readFile',
          expectedProjectPath: 'docs',
          workspaceId: 'workspace-a',
          directory: 'guide',
          path: 'design.md',
        })
      ).json();
      assert.equal(file.text, '# Changed\n');
      const imageOutside = join(temp, 'image-outside');
      const imageSamples = JSON.parse(await readFile('tests/fixtures/files-contract.json', 'utf8'));
      const imageSelection = {
        workspaceId: 'workspace-a',
        directory: 'guide',
        path: 'design.md',
        expectedProjectPath: 'docs',
      };
      const putImage = {
        operation: 'putImage',
        ...imageSelection,
        base64: imageSamples.image.base64,
      };
      const storedImageResponse = await request(putImage);
      assert.equal(storedImageResponse.status, 200);
      const { source } = await storedImageResponse.json();
      assert.equal(source, imageSamples.imageStored.source);
      assert.equal((await (await request(putImage)).json()).source, source);
      const imageRead = { operation: 'readImage', ...imageSelection, source };
      assert.deepEqual(await (await request(imageRead)).json(), imageSamples.image);
      assert.equal((await request({ ...putImage, expectedProjectPath: 'other' })).status, 409);
      assert.equal((await request({ ...putImage, workspace: imageOutside })).status, 400);
      assert.equal((await request({ ...putImage, workspaceId: 'unregistered' })).status, 404);
      assert.equal((await request({ ...putImage, path: '../outside.md' })).status, 400);
      assert.equal((await request({ ...imageRead, source: '../secret.png' })).status, 400);
      assert.equal(
        (await request({ ...putImage, base64: Buffer.from('<svg/>').toString('base64') })).status,
        400,
      );
      // Image JSON is separately budgeted above the unchanged 2 MiB text-response limit.
      const largeRaster = Buffer.concat([
        Buffer.from(imageSamples.image.base64, 'base64'),
        Buffer.alloc(2 * 1024 * 1024),
      ]);
      const largeResult = await request({ ...putImage, base64: largeRaster.toString('base64') });
      assert.equal(largeResult.status, 200);
      const largeSource = (await largeResult.json()).source;
      assert.equal(
        (await (await request({ ...imageRead, source: largeSource })).json()).base64,
        largeRaster.toString('base64'),
      );
      await mkdir(join(workspace, 'docs/guide/unsafe'), { recursive: true });
      await writeFile(join(workspace, 'docs/guide/unsafe/test.md'), '# Safe');
      await mkdir(imageOutside, { recursive: true });
      await symlink(
        imageOutside,
        join(workspace, 'docs/guide/unsafe/assets'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      assert.equal((await request({ ...putImage, path: 'unsafe/test.md' })).status, 403);
      await writeFile(join(workspace, 'docs/guide', source), 'corrupt');
      assert.equal((await request(putImage)).status, 409);
      assert.equal((await request(imageRead)).status, 400);
      assert.equal(await readFile(join(workspace, 'docs/guide', source), 'utf8'), 'corrupt');
      const fakeToken = 'test-only-value';
      const readCredential = async () =>
        parseYunxiaoStatus(await (await request({ operation: 'readYunxiao' })).json());
      const initial = await readCredential();
      const saveCredential = {
        operation: 'saveYunxiao',
        org: 'example',
        project: 'demo',
        token: fakeToken,
        expectedRevision: initial.revision,
      };
      const created = parseYunxiaoStatus(await (await request(saveCredential)).json());
      const clear = { operation: 'clearYunxiao', expectedRevision: created.revision };
      assert.equal((await request({ ...clear, expectedRevision: initial.revision })).status, 409);
      assert.equal((await request({ ...clear, token: 'invalid' })).status, 400);
      const credentialCleared = parseYunxiaoStatus(await (await request(clear)).json());
      assert.deepEqual(credentialCleared, {
        org: 'example',
        project: 'demo',
        configured: false,
        revision: credentialCleared.revision,
      });
      assert.deepEqual(
        await (
          await request({
            operation: 'saveYunxiao',
            expectedRevision: credentialCleared.revision,
            org: 'example',
            project: 'demo',
            token: fakeToken,
          })
        ).json(),
        created,
      );
      assert.deepEqual(await (await request({ operation: 'readYunxiao' })).json(), {
        org: 'example',
        project: 'demo',
        configured: true,
        revision: created.revision,
      });
      const branch = 'feature/test/2026-12-24-demo';
      const directory = 'test/2026-12-24-demo';
      const root = join(workspace, 'docs', directory);
      await mkdir(root, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', branch], { cwd: workspace });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-qm',
          'initial',
        ],
        { cwd: workspace },
      );
      const realFetch = globalThis.fetch;
      let images = 0;
      let updating = false;
      let race = false;
      const commentsFile = join(root, '评论.md');
      const bodyFile = join(root, 'demo-需求文档.md');
      const serial = 'DEMO-10001';
      const img = 'https://devops.aliyun.com/projex/api/workitem/file/url?fileIdentifier=pic';
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname === '127.0.0.1') return realFetch(input, init);
        if (url.hostname === 'test.aliyuncs.com') {
          assert.equal(new Headers(init?.headers).has('x-yunxiao-token'), false);
          if (url.pathname === '/pic') {
            images++;
            return new Response(Buffer.from('89504e470d0a1a0a', 'hex'));
          }
          if (race) await writeFile(commentsFile, 'concurrent edit');
          return new Response(updating ? 'world' : 'hello');
        }
        assert.equal(url.hostname, 'openapi-rdc.aliyuncs.com');
        assert.equal(new Headers(init?.headers).get('x-yunxiao-token'), fakeToken);
        if (url.pathname.endsWith('/' + serial)) return new Response(null, { status: 404 });
        if (url.pathname.endsWith('/workitems:search')) {
          assert.equal(init?.method, 'POST');
          return Response.json([{ id: 'item', serialNumber: serial }]);
        }
        if (url.pathname.endsWith('/item'))
          return Response.json({
            id: 'item',
            serialNumber: serial,
            subject: updating ? 'renamed' : 'demo',
            formatType: 'RICHTEXT',
            description: JSON.stringify({
              htmlValue:
                (updating ? '<p>New text</p>' : '') +
                '<h2>Title</h2><p><img src="' +
                img +
                '"></p><table><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c|d</td></tr></table>',
            }),
          });
        if (url.pathname.endsWith('/item/files/pic'))
          return Response.json({ url: 'https://test.aliyuncs.com/pic?signature=temp', size: 8 });
        if (url.pathname.endsWith('/item/attachments'))
          return Response.json([
            { fileName: '../report.txt', size: 5, url: 'https://test.aliyuncs.com/file' },
          ]);
        if (url.pathname.endsWith('/item/comments'))
          return Response.json([
            {
              user: { name: 'Test' },
              id: '2',
              parentId: '1',
              gmtCreate: updating ? '2026-12-09T19:01:17+08:00' : 1796814077000,
              contentFormat: 'MARKDOWN',
              content: updating ? 'New comment' : 'Reply ![img](' + img + ')',
            },
          ]);
        throw Error('unexpected request');
      };
      try {
        assert.deepEqual(
          await (
            await request({
              ...saveCredential,
              operation: 'testYunxiao',
              org: 'different',
              expectedRevision: created.revision,
            })
          ).json(),
          created,
        );
        assert.deepEqual(await readCredential(), created);
        const lookup = { workspaceId: 'workspace-a', serial };
        const item = await (await request({ ...lookup, operation: 'lookupRequirement' })).json();
        assert.deepEqual(item, { itemId: 'item', subject: 'demo' });
        const pull = {
          ...lookup,
          ...item,
          operation: 'pullRequirement',
          expectedProjectPath: 'docs',
          branch,
          directory,
        };
        const stalePull = await request({ ...pull, directory: 'guide' });
        assert.equal(stalePull.status, 409, await stalePull.text());
        const response = await request(pull);
        assert.deepEqual(await response.json(), { path: 'demo-需求文档.md' });
        const body = await readFile(join(root, 'demo-需求文档.md'), 'utf8');
        assert.match(body, /## Title/);
        assert.ok(body.includes('| a | c\\|d |'));
        assert.ok(body.includes('assets/images/'));
        assert.doesNotMatch(body, /Reply|report|https:/);
        assert.equal(images, 1);
        assert.match(await readFile(commentsFile, 'utf8'), /2026-12-09T11:01:17\.000Z/);
        assert.match(
          await readFile(join(root, '评论.md'), 'utf8'),
          /Reply !\[img\]\(assets\/images\//,
        );
        const links = await readFile(join(root, '附件清单.md'), 'utf8');
        const attachment = links.match(/assets\/attachments\/[a-f0-9]+\.txt/)?.[0];
        assert.ok(attachment);
        assert.equal(await readFile(join(root, attachment), 'utf8'), 'hello');
        assert.doesNotMatch(
          await readFile(join(root, '云效原始数据.json'), 'utf8'),
          /signature=temp|test-only-value/,
        );
        await writeFile(join(root, 'demo-需求文档.md'), 'local');
        assert.equal((await request(pull)).status, 409);
        assert.equal(await readFile(bodyFile, 'utf8'), 'local');
        const target = { ...lookup, directory, expectedProjectPath: 'docs', branch };
        const prepare = { ...target, operation: 'prepareRequirementUpdate' };
        assert.equal((await request({ ...prepare, serial: 'DEMO-1' })).status, 409);
        const before = await (await request(prepare)).json();
        assert.equal(before.subject, 'demo');
        assert.match(before.expectedRevision, /^[0-9a-f]{64}$/);
        const update = {
          ...target,
          operation: 'updateRequirement',
          expectedRevision: before.expectedRevision,
        };
        updating = true;
        const originalComments = await readFile(commentsFile, 'utf8');
        const originalRaw = await readFile(join(root, '云效原始数据.json'), 'utf8');
        race = true;
        const conflict = await request(update);
        assert.equal((await conflict.json()).error, 'FILE_CHANGED');
        assert.equal(await readFile(commentsFile, 'utf8'), 'concurrent edit');
        assert.equal(await readFile(bodyFile, 'utf8'), 'local');
        race = false;
        await writeFile(commentsFile, originalComments);
        const marker = join(root, '.demo-需求文档.md.devdoc-recovery.json');
        await writeFile(marker, 'pending');
        assert.equal((await (await request(update)).json()).error, 'FILE_RECOVERY_REQUIRED');
        assert.equal(await readFile(commentsFile, 'utf8'), originalComments);
        assert.equal(await readFile(join(root, '附件清单.md'), 'utf8'), links);
        assert.equal(await readFile(join(root, '云效原始数据.json'), 'utf8'), originalRaw);
        await rm(marker);
        assert.deepEqual(await (await request(update)).json(), { path: 'demo-需求文档.md' });
        assert.match(await readFile(bodyFile, 'utf8'), /New text/);
        assert.match(await readFile(commentsFile, 'utf8'), /New comment/);
        assert.match(await readFile(commentsFile, 'utf8'), /2026-12-09T11:01:17\.000Z/);
        assert.match(await readFile(join(root, '云效原始数据.json'), 'utf8'), /renamed/);
        const newLinks = await readFile(join(root, '附件清单.md'), 'utf8');
        assert.notEqual(newLinks, links);
        assert.equal(await readFile(join(root, attachment), 'utf8'), 'hello');
        assert.equal((await request(update)).status, 409);
      } finally {
        globalThis.fetch = realFetch;
      }
      const formats = JSON.parse(await readFile('tests/fixtures/file-formats.json', 'utf8'));
      for (const sample of formats.editable) {
        const target = join(workspace, 'docs/guide', sample.path);
        await writeFile(target, sample.text);
        const command = {
          workspaceId: 'workspace-a',
          directory: 'guide',
          path: sample.path,
          expectedProjectPath: 'docs',
        };
        const text = sample.text + ' ';
        const saved = await request({
          operation: 'writeFile',
          ...command,
          text,
          expectedText: sample.text,
        });
        assert.equal(saved.status, 200, sample.path);
        assert.equal(
          (await (await request({ operation: 'readFile', ...command })).json()).text,
          text,
        );
        assert.equal(await readFile(target, 'utf8'), text);
        await rm(target);
      }

      assert.equal(
        (
          await request({
            operation: 'readFile',
            expectedProjectPath: 'docs',
            workspaceId: 'workspace-a',
            directory: 'guide',
            path: '../private.txt',
          })
        ).status,
        400,
      );
      assert.equal(
        (await request({ operation: 'listFiles', workspaceId: 'unknown', directory: 'guide' }))
          .status,
        404,
      );
      const outside = join(temp, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'secret.txt'), 'private');
      await symlink(
        outside,
        join(workspace, 'docs/guide/escape'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const denied = await request({
        operation: 'readFile',
        expectedProjectPath: 'docs',
        workspaceId: 'workspace-a',
        directory: 'guide',
        path: 'escape/secret.txt',
      });
      assert.equal(denied.status, 403);
      assert.doesNotMatch(await denied.text(), /private/);
      assert.equal((await request({ ...write, path: 'escape/secret.txt' })).status, 403);
      peer.principal.kind = 'guest';
      assert.equal((await request(skills)).status, 403);
      assert.equal((await request(listBackends)).status, 403);
      assert.equal((await request(testBackend)).status, 403);
      assert.equal((await request(writing)).status, 403);
      assert.equal(
        (
          await request({
            operation: 'previewPromptSkill',
            workspaceId: 'workspace-a',
            name: 'asd-ste100',
          })
        ).status,
        403,
      );
      assert.equal((await request({ operation: 'readSettings' })).status, 403);
      assert.equal(
        (await request({ operation: 'saveSettings', settings: {}, expected: {} })).status,
        403,
      );

      assert.equal((await request({ operation: 'catalog' })).status, 403);
      assert.equal((await request(write)).status, 403);
      assert.equal(
        (
          await request({
            operation: 'readFile',
            expectedProjectPath: 'docs',
            workspaceId: 'workspace-a',
            directory: 'guide',
            path: 'design.md',
          })
        ).status,
        403,
      );
      peer.principal.kind = 'owner';
      let release: (() => void) | undefined;
      delayEdit = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        editEntered = resolve;
      });
      const queued = request({
        operation: 'saveSettings',
        settings: defaults,
        expected: savedConfig,
      });
      await entered;
      await close();
      assert.equal((await queued).status, 499, 'Unload cannot await an edit queued behind Loader');
      release?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(stored, savedConfig, 'An unloaded queued edit must not commit');
    } finally {
      await close();
      await disposer?.();
      assert.equal(route, undefined);
      assert.notEqual(children[0].exitCode, null);
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  'unload during Worker startup waits for native process shutdown',
  { timeout: 15_000 },
  async () => {
    const host: { apply: typeof apply } = await import(
      pathToFileURL(join(packageRoot, 'lib/host.js')).href
    );
    const temp = await mkdtemp(join(tmpdir(), 'devdoc-unload-'));
    const { service, children } = processService();
    let dispose: (() => Promise<void>) | undefined;
    const ctx: HostContext = {
      effect: (setup) => {
        dispose = setup();
      },
      subprocess: service,
      get: () => ({ dir: temp }),
      workspaceRegistry: { list: () => [], environments: { mainDirectory: () => assert.fail() } },
      webServer: {
        register: () => {
          throw new Error('must not register after disposal');
        },
      },
    };
    try {
      const starting = host.apply(ctx);
      const rejected = assert.rejects(starting);
      await dispose?.();
      await rejected;
      assert.equal(children.length, 1);
      assert.notEqual(children[0].exitCode, null);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
