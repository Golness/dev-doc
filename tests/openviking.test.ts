import { parseOverview } from '../src/shared/overview';
import { startWorker } from '../src/host/worker';
import { applicableRules } from '../src/host/applicableRules';
import { PromptSkills } from '../src/host/execution/skills';
import type { PromptContext } from '../src/host/execution/prompt';
import { writeFileSync } from 'node:fs';
import { resolveRules } from '../src/host/ruleResolver';
import { judgmentTool } from '../src/host/ruleJudgment';
import { discovery, numberDocument, readMatches } from '../src/host/ruleEvidence';
import { parseRulePage } from '../src/shared/applicableRules';
import { saveConfiguration } from '../src/host/openvikingExistingConfig';
import { mergeOpenViking } from '../src/shared/openviking';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { brandString, type Branded } from '@deepseek-ai/dsh-brand';
import type { WorkspaceId } from '../src/shared/dsh-identity';
import type { HostContext, HostImageRef, HostStreamChunk } from '../src/host/contracts';
import type { apply } from '../src/host/index';
import {
  defaultOpenViking,
  parseImportStatus,
  parseImportSnapshot,
  parseStandards,
  parseOpenVikingCheck,
  parseOpenVikingSettings,
  type ImportRecord,
  type OpenVikingDraft,
} from '../src/shared/openviking';
import { parseConfig, parseSettings } from '../src/shared/settings';
import {
  parseManagement,
  defaultManagement,
  parseDoctor,
  parseRuntime,
  parseGeneralModels,
  type ManagementDraft,
} from '../src/shared/openvikingManagement';
import { processService } from './helpers';

const packageRoot = process.env.DEVDOC_PACKAGE_ROOT ?? process.cwd();
const secret = 'openviking-integration-secret';
const embeddingSecret = 'openviking-test-embedding-secret';
const vlmSecret = 'openviking-test-vlm-secret';
const replacementEmbeddingSecret = 'openviking-test-embedding-replacement';
const runFile = promisify(execFile);
const selection = {
  workspaceId: 'workspace-ov',
  expectedProjectPath: 'docs',
  directory: 'guide',
  path: 'design.xml',
};
const originalText = '<?xml version="1.0"?>\r\n<design>原文 &amp; ```</design>\r\n';

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

/** Own only the upstream HTTP service; Host, native process and SQLite remain real. */
async function fixture(
  t: TestContext,
  document = { path: selection.path, text: originalText },
  modelServices: Pick<HostContext, 'llm' | 'attachments'> = {},
) {
  const temp = await mkdtemp(join(tmpdir(), 'devdoc-openviking-'));
  const workspace = join(temp, 'workspace');
  const selected = { ...selection, path: document.path };
  const file = join(workspace, 'docs/guide', document.path);
  const { service, children } = processService();
  let route: Parameters<HostContext['webServer']['register']>[0] | undefined;
  let close: (() => Promise<void>) | undefined;
  let dispose: (() => Promise<void>) | undefined;
  let update: ((config: unknown) => void) | undefined;
  let stored: Record<string, unknown> = {};
  const writes: ReturnType<typeof parseConfig>[] = [];
  let failConfigWrite = false;
  const entry = {};
  const events = new EventEmitter();
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const upstream = {
    file: '{}',
    revision: 1,
    writable: true,
    auth: 'identity' as 'identity' | 'apiKey',
    identity: { account: defaultOpenViking.account, user: defaultOpenViking.user },
    resolvedUser: undefined as string | undefined,
    resolvedAccount: undefined as string | undefined,
    deny: false,
    ready: true,
    corruptDownload: false,
    task: 'completed' as 'running' | 'completed' | 'failed',
    taskPolls: 0,
    requests: [] as { method: string; path: string; account: string; user: string }[],
    batches: [] as Record<string, unknown>[],
    indexes: [] as Record<string, unknown>[],
    current: new Map<string, Buffer>(),
    afterRead: (_uri: string) => {},
    changeBeforePublish: false,
    failRemove: false,
    holdRemove: false,
    removeDisappeared: false,
    releaseRemove: () => {},
    keepRemoved: false,
    remoteDirectory: false,
    errors: [] as unknown[],
    modelFailure: null as 'embedding-model' | 'text-model' | 'vision-model' | null,
    embeddingVector: [0.1, 0.2, 0.3] as unknown[],
    nonFiniteEmbedding: false,
    modelCalls: [] as { path: string; body: Record<string, unknown> }[],
  };
  const remote = createServer((req, res) => {
    const handle = async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      upstream.requests.push({
        method: req.method ?? '',
        path: url.pathname,
        account: String(req.headers['x-openviking-account'] ?? ''),
        user: String(req.headers['x-openviking-user'] ?? ''),
      });
      res.setHeader('Content-Type', 'application/json');
      const json = (value: unknown, status = 200) => {
        res.writeHead(status);
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/v1/admin/configuration') {
        assert.equal(url.searchParams.get('source'), 'file');
        if (req.method === 'PATCH') {
          let body = '';
          for await (const chunk of req) body += chunk;
          const patch = object(JSON.parse(body));
          if (!upstream.writable) return json({}, 403);
          if (patch.revision !== String(upstream.revision)) return json({}, 409);
          upstream.file = String(patch.content);
          upstream.revision++;
        }
        return json({
          status: 'ok',
          result: {
            content: upstream.file,
            revision: String(upstream.revision),
            writable: upstream.writable,
          },
        });
      }
      if (url.pathname.startsWith('/models/v1/')) {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['x-api-key'], undefined);
        assert.equal(req.headers['x-openviking-account'], undefined);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          assert.ok(Buffer.isBuffer(chunk));
          size += chunk.length;
          assert.ok(size <= 2 * 1024 * 1024);
          chunks.push(chunk);
        }
        const body = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        upstream.modelCalls.push({ path: url.pathname, body });
        if (url.pathname === '/models/v1/embeddings') {
          assert.equal(req.headers.authorization, `Bearer ${embeddingSecret}`);
          assert.equal(body.model, 'test-embedding');
          if (upstream.modelFailure === 'embedding-model') {
            json({ error: { message: embeddingSecret } }, 401);
          } else if (upstream.nonFiniteEmbedding) {
            res.end('{"data":[{"index":0,"embedding":[1e999,0.2,0.3]}]}');
          } else {
            json({ data: [{ index: 0, embedding: upstream.embeddingVector }], model: body.model });
          }
          return;
        }
        assert.equal(url.pathname, '/models/v1/chat/completions');
        assert.equal(req.headers.authorization, `Bearer ${vlmSecret}`);
        assert.equal(body.model, 'test-vlm');
        assert.ok(Array.isArray(body.messages));
        const vision = body.messages.some((input: unknown) => {
          const message = object(input);
          return (
            Array.isArray(message.content) &&
            message.content.some((input: unknown) => object(input).type === 'image_url')
          );
        });
        const id = vision ? 'vision-model' : 'text-model';
        if (upstream.modelFailure === id) {
          json({ error: { message: vlmSecret } }, 401);
        } else {
          json({
            choices: [
              { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
            ],
          });
        }
        return;
      }
      if (upstream.deny) {
        json({ error: `denied ${secret}` }, 401);
        return;
      }
      if (upstream.auth === 'apiKey') {
        assert.equal(req.headers['x-api-key'], secret);
      } else {
        assert.equal(req.headers['x-api-key'], undefined);
      }
      assert.equal(req.headers['x-openviking-account'], upstream.identity.account);
      assert.equal(req.headers['x-openviking-user'], upstream.identity.user);
      if (req.method === 'DELETE') {
        assert.equal(url.pathname, '/api/v1/fs');
        assert.equal(url.searchParams.get('recursive'), 'false');
        assert.equal(url.searchParams.get('wait'), 'false');
        const uri = url.searchParams.get('uri') ?? '';
        if (upstream.holdRemove) {
          await new Promise<void>((resolve) => {
            upstream.releaseRemove = resolve;
            events.emit('removing');
          });
        }
        if (upstream.failRemove) return json({ error: 'delete failed' }, 500);
        if (upstream.removeDisappeared) {
          upstream.current.delete(uri);
          return json({ error: 'already absent' }, 404);
        }
        if (!upstream.keepRemoved) upstream.current.delete(uri);
        json({ status: 'ok', result: {} });
        return;
      }
      if (req.method === 'GET') {
        switch (url.pathname) {
          case '/health':
            json({
              status: 'healthy',
              account_id: upstream.resolvedAccount ?? upstream.identity.account,
              user_id: upstream.resolvedUser ?? upstream.identity.user,
            });
            return;
          case '/ready':
            json({ status: upstream.ready ? 'ready' : 'starting' }, upstream.ready ? 200 : 503);
            return;
          case '/api/v1/system/status':
            json({
              status: 'ok',
              result: { initialized: true, user: upstream.resolvedUser ?? upstream.identity.user },
            });
            return;
          case '/api/v1/fs/stat': {
            const uri = url.searchParams.get('uri') ?? '';
            if (!upstream.current.has(uri)) return json({ error: 'not found' }, 404);
            json({ status: 'ok', result: { uri, isDir: upstream.remoteDirectory } });
            return;
          }

          case '/api/v1/content/read': {
            assert.equal(url.searchParams.get('raw'), 'true');
            const uri = url.searchParams.get('uri') ?? '';
            const bytes = upstream.current.get(uri);
            upstream.afterRead(uri);
            if (!bytes) return json({ error: 'missing' }, 404);
            return json({ status: 'ok', result: bytes.toString('utf8') });
          }
          case '/api/v1/content/download': {
            const uri = url.searchParams.get('uri') ?? '';
            const bytes = upstream.current.get(uri);
            if (!bytes) {
              json({ error: 'not found' }, 404);
              return;
            }
            res.setHeader('Content-Type', 'application/octet-stream');
            res.end(
              upstream.corruptDownload ? Buffer.concat([bytes, Buffer.from('corrupt')]) : bytes,
            );
            return;
          }
          case '/api/v1/tasks/index-1':
            upstream.taskPolls++;
            events.emit('task');
            json({ status: 'ok', result: { status: upstream.task } });
            return;
        }
      }
      assert.equal(req.method, 'POST');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        assert.ok(Buffer.isBuffer(chunk));
        size += chunk.length;
        assert.ok(size <= 2 * 1024 * 1024);
        chunks.push(chunk);
      }
      const body = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      switch (url.pathname) {
        case '/api/v1/search/find': {
          const root = 'viking://resources/development-standards/items';
          const conds = object(body.filter).conds;
          const first = root + '/rust/RUST-001.md';
          assert.ok(Array.isArray(conds));
          assert.deepEqual(
            conds,
            conds.length === 1 ? [first] : [first, root + '/rust/RUST-002.md'],
          );
          assert.deepEqual(body, {
            query: '输入校验',
            target_uri: [root + '/projects/demo', root + '/rust'],
            filter: { op: 'must', field: 'uri', conds },

            limit: 24,
            level: 2,
          });
          return json({
            status: 'ok',
            result: {
              resources: [{ uri: root + '/rust/RUST-001.md' }],
            },
          });
        }
        case '/api/v1/fs/mkdir':
          assert.equal(typeof body.uri, 'string');
          json({ status: 'ok', result: {} });
          return;
        case '/api/v1/content/batch-write': {
          // OpenViking 0.5.5 rejects unknown HTTP fields, including use_snapshot.
          assert.deepEqual(Object.keys(body).sort(), [
            'defer_processing',
            'operations',
            'root_uri',
            'skip_conflicts',
            'wait',
          ]);
          if (body.defer_processing === false) {
            assert.equal(body.wait, true);
            assert.equal(body.skip_conflicts, false);
            assert.ok(Array.isArray(body.operations));
            const operation = object(body.operations[0]);
            const uri = String(operation.uri);
            assert.equal(body.root_uri, uri.slice(0, uri.lastIndexOf('/')));
            if (upstream.changeBeforePublish) {
              upstream.current.set(uri, Buffer.from('external edit'));
              upstream.changeBeforePublish = false;
            }
            const previous = upstream.current.get(uri);
            if (
              (operation.if_absent && previous) ||
              (operation.expected_sha256 &&
                (!previous ||
                  createHash('sha256').update(previous).digest('hex') !==
                    operation.expected_sha256))
            ) {
              json({ error: 'conflict' }, 409);
              return;
            }
            assert.equal(typeof operation.content, 'string');
            upstream.current.set(uri, Buffer.from(String(operation.content)));
            upstream.batches.push(body);
            upstream.indexes.push({ uri, content: operation.content });
            json({ status: 'ok', result: { task_id: 'index-1' } });
            return;
          }
          assert.fail('Remote archives must not be written');
        }
        default:
          assert.fail(`Unexpected upstream route: ${req.method} ${url.pathname}`);
      }
    };
    void handle().catch((error: unknown) => {
      upstream.errors.push(error);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'mock contract failure' }));
    });
  });
  const server = createServer((req, res) => {
    if (!route) {
      res.writeHead(503);
      res.end();
      return;
    }
    void route.handler(req, res, peer).catch((error: unknown) => {
      upstream.errors.push(error);
      res.destroy();
    });
  });
  // Register cleanup before startup so stale packages and partial activation release resources.
  t.after(async () => {
    try {
      await close?.();
      await dispose?.();
    } finally {
      await Promise.all([closeServer(server), closeServer(remote)]);
      await rm(temp, { recursive: true, force: true });
    }
    assert.equal(route, undefined);
    for (const child of children) {
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'Worker must exit');
    }
    assert.deepEqual(upstream.errors, [], 'Mock HTTP contract failures');
  });
  await mkdir(join(workspace, 'docs/guide'), { recursive: true });
  await writeFile(file, document.text);
  await runFile('git', ['init', '--initial-branch=feature/developer/2026-12-15-guide'], {
    cwd: workspace,
    windowsHide: true,
  });
  const baseUrl = await listen(remote);
  function lookup(key: 'profileContext'): { dir: string };
  function lookup(key: 'llm'): HostContext['llm'];
  function lookup(key: 'attachments'): HostContext['attachments'];
  function lookup(key: string) {
    if (key === 'profileContext') return { dir: temp };
    if (key === 'llm') return modelServices.llm;
    if (key === 'attachments') return modelServices.attachments;
    return undefined;
  }
  const ctx: HostContext = {
    ...modelServices,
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
        assert.equal(target, entry);
        const candidate = change(stored, {});
        if (failConfigWrite) throw new Error('configuration disk failure');
        writes.push(parseConfig(candidate));
        stored = candidate;
        update?.(candidate);
      },
    },
    effect(setup) {
      dispose = setup();
    },
    subprocess: service,
    get: lookup,
    workspaceRegistry: {
      environments: { mainDirectory: () => workspace },
      list: () => [
        {
          id: brandString<WorkspaceId>(selection.workspaceId),
          defaultEnvironmentId: brandString<Branded<'EnvironmentId'>>('main'),
          title: 'demo-system',
          sessionIds: [],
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
  const host: { apply: typeof apply } = await import(
    pathToFileURL(join(packageRoot, 'lib/host.js')).href
  );
  const assertRegistered = () => assert.equal(route?.auth, 'required');
  close = await host.apply(ctx);
  assertRegistered();
  const url = `${await listen(server)}/dev-doc/api`;
  const request = (value: unknown) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
      signal: AbortSignal.timeout(10_000),
    });
  const json = async (value: unknown, status = 200): Promise<unknown> => {
    const response = await request(value);
    const text = await response.text();
    for (const key of [secret, embeddingSecret, vlmSecret, replacementEmbeddingSecret]) {
      assert.ok(!text.includes(key), 'Host responses must never expose a credential');
    }
    assert.equal(response.status, status, text);
    return JSON.parse(text);
  };
  const settings: OpenVikingDraft = { ...defaultOpenViking, baseUrl };
  const management: ManagementDraft = {
    mode: 'managed',
    pythonPath: 'python',
    port: Number(new URL(baseUrl).port),
    embedding: { model: 'test-embedding', apiBase: `${baseUrl}/models/v1`, dimension: 3 },
    vlm: { source: 'custom', model: 'test-vlm', apiBase: `${baseUrl}/models/v1` },
    embeddingApiKey: embeddingSecret,
    vlmApiKey: vlmSecret,
  };
  const readSettings = async () =>
    parseOpenVikingSettings(await json({ operation: 'readOpenViking' }));
  const save = async (draft: OpenVikingDraft = settings) => {
    const before = await readSettings();
    return parseOpenVikingSettings(
      await json({
        operation: 'saveOpenViking',
        settings: draft,
        expectedRevision: before.revision,
      }),
    );
  };
  const status = async () =>
    parseImportSnapshot(await json({ operation: 'openVikingStatus', ...selected }));
  const start = async (expectedText = document.text) =>
    parseImportStatus(await json({ operation: 'importOpenViking', ...selected, expectedText }));
  const waitFor = async (state: ImportRecord['state'], phase?: string) => {
    const deadline = Date.now() + 10_000;
    let last;
    do {
      last = (await status()).record;
      if (last?.state === state && (!phase || last.phase === phase)) return last;
      if (last && ['failed', 'interrupted', 'succeeded'].includes(last.state)) {
        assert.fail(`Unexpected terminal receipt: ${JSON.stringify(last)}`);
      }
      await setTimeout(25);
    } while (Date.now() < deadline);
    assert.fail(`Timed out waiting for ${state}/${phase ?? '*'}: ${JSON.stringify(last)}`);
  };
  return {
    upstream,
    peer,
    file,
    workspace,
    settings,
    management,
    profileDir: temp,
    url,
    json,
    save,
    readSettings,
    status,
    start,
    waitFor,
    async restart() {
      const previous = children.at(-1);
      assert.ok(previous, 'Restart must replace a real Worker');
      const count = children.length;
      await close?.();
      await dispose?.();
      assert.equal(route, undefined, 'Shutdown must unregister the Host route');
      assert.equal(update, undefined, 'Shutdown must detach the configuration listener');
      assert.ok(previous.exitCode !== null || previous.signalCode !== null, 'Worker must exit');
      const requestsAtStop = upstream.requests.length;
      close = undefined;
      dispose = undefined;
      // Keep the profile database, saved configuration and current remote files across generations.
      close = await host.apply(ctx, stored);
      assert.equal(children.length, count + 1);
      assertRegistered();
      return { requestsAtStop };
    },
    async waitForRemoval() {
      await once(events, 'removing', { signal: AbortSignal.timeout(10_000) });
    },
    async waitForTask() {
      if (upstream.taskPolls === 0) {
        await once(events, 'task', { signal: AbortSignal.timeout(10_000) });
      }
    },
    config: () => parseConfig(stored),
    writes,
    setProject(management: ManagementDraft) {
      stored = { ...stored, openViking: mergeOpenViking({ ...settings, management }) };
      update?.(stored);
    },
    failConfigWrite(value: boolean) {
      failConfigWrite = value;
    },
  };
}

test('creation uses the saved default after restart without changing the branch identity', async (t) => {
  const f = await fixture(t);
  const context = async () =>
    object(await f.json({ operation: 'creationContext', workspaceId: selection.workspaceId }));
  const initial = await context();
  assert.equal(initial.developer, 'developer');
  const basic = parseSettings(await f.json({ operation: 'readSettings' }));
  const settings = { ...basic, defaultUsername: 'configured-user' };
  await f.json({ operation: 'saveSettings', settings, expected: basic });
  await f.restart();
  assert.deepEqual(await context(), { ...initial, developer: 'configured-user' });
  await f.json({ operation: 'saveSettings', settings: basic, expected: settings });
  assert.deepEqual(await context(), initial);
});

test(
  'OpenViking settings hide secrets, enforce CAS and preserve basic configuration',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const initial = await f.readSettings();
    assert.equal(initial.configured, false);
    assert.equal(initial.hasApiKey, false);
    assert.deepEqual(initial.settings, defaultOpenViking);
    const basic = { defaultUsername: 'alice', requestTimeoutMs: 5000, startupTimeoutMs: 20000 };
    await f.json({
      operation: 'saveSettings',
      settings: basic,
      expected: { requestTimeoutMs: 15000, startupTimeoutMs: 10000 },
    });
    const saved = await f.save({ ...f.settings, authMode: 'apiKey', apiKey: secret });
    assert.equal(saved.configured, true);
    assert.equal(saved.hasApiKey, true);
    assert.notEqual(saved.revision, initial.revision);
    assert.deepEqual(parseSettings(await f.json({ operation: 'readSettings' })), basic);
    assert.equal(f.config().openViking?.apiKey, secret);
    assert.deepEqual(
      await f.json(
        {
          operation: 'saveOpenViking',
          settings: f.settings,
          expectedRevision: initial.revision,
        },
        409,
      ),
      { error: 'SETTINGS_CONFLICT' },
    );
    assert.deepEqual(await f.readSettings(), saved);

    const retained = await f.save({ ...saved.settings, rootUri: 'viking://resources/changed' });
    assert.equal(retained.hasApiKey, true);
    assert.equal(f.config().openViking?.apiKey, secret);
    const basicUpdate = { ...basic, defaultUsername: 'bob', requestTimeoutMs: 6000 };
    const connection = f.config().openViking;
    await f.json({ operation: 'saveSettings', settings: basicUpdate, expected: basic });
    assert.deepEqual(f.config().openViking, connection);
    assert.deepEqual(await f.readSettings(), retained);

    f.failConfigWrite(true);
    await f.json(
      {
        operation: 'saveOpenViking',
        settings: f.settings,
        expectedRevision: retained.revision,
      },
      500,
    );
    assert.deepEqual(await f.readSettings(), retained);
    assert.deepEqual(f.config().openViking, connection);
    f.failConfigWrite(false);
    const cleared = await f.save({ ...f.settings, clearApiKey: true });
    assert.equal(cleared.hasApiKey, false);
    assert.equal(f.config().openViking?.apiKey, '');
    assert.deepEqual(parseSettings(await f.json({ operation: 'readSettings' })), basicUpdate);
    const beforeDenied = f.config();
    const beforeRequests = f.upstream.requests.length;
    f.peer.principal.kind = 'guest';
    for (const command of [
      { operation: 'readStandards' },
      { operation: 'readOpenViking' },
      { operation: 'saveOpenViking', settings: f.settings, expectedRevision: cleared.revision },
      { operation: 'testOpenViking', settings: f.settings },
      { operation: 'doctorOpenViking', settings: f.settings },
      { operation: 'runtimeOpenViking' },
      { operation: 'startOpenViking' },
      { operation: 'stopOpenViking' },
      { operation: 'openVikingModels' },
      { operation: 'openVikingStatus', ...selection },
      { operation: 'removeOpenViking', ...selection, expectedUri: 'viking://resources/injected' },
      { operation: 'importOpenViking', ...selection, expectedText: originalText },
    ]) {
      assert.deepEqual(await f.json(command, 403), { error: 'FORBIDDEN' });
    }
    assert.deepEqual(f.config(), beforeDenied);
    assert.equal(f.upstream.requests.length, beforeRequests);
  },
);

test(
  'OpenViking probes health, readiness and upstream authentication without saving drafts',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const initial = await f.readSettings();
    const check = async (settings = f.settings) =>
      parseOpenVikingCheck(await f.json({ operation: 'testOpenViking', settings }));
    assert.deepEqual(await check(), {
      health: true,
      ready: true,
      initialized: true,
      error: null,
    });
    assert.deepEqual(await f.readSettings(), initial, 'Testing a draft must not save it');
    f.upstream.ready = false;
    assert.deepEqual(await check(), {
      health: true,
      ready: false,
      initialized: true,
      error: 'OV_NOT_READY',
    });
    f.upstream.ready = true;
    f.upstream.auth = 'apiKey';
    await f.save({ ...f.settings, authMode: 'apiKey', apiKey: secret });
    assert.deepEqual(await check({ ...f.settings, authMode: 'apiKey' }), {
      health: true,
      ready: true,
      initialized: true,
      error: null,
    });
    const saved = await f.readSettings();
    f.upstream.deny = true;
    assert.deepEqual(await check({ ...f.settings, authMode: 'apiKey' }), {
      health: false,
      ready: false,
      initialized: false,
      error: 'OV_AUTH',
    });
    assert.deepEqual(await f.readSettings(), saved);
    assert.notEqual(saved.revision, initial.revision);
    assert.deepEqual(
      new Set(f.upstream.requests.map((request) => request.path)),
      new Set(['/health', '/ready', '/api/v1/system/status', '/api/v1/admin/configuration']),
    );
  },
);

test(
  'OpenViking overwrites current files, deduplicates requests and retries failed indexing tasks',
  { timeout: 40_000 },
  async (t) => {
    const f = await fixture(t);
    await f.json({ operation: 'importOpenViking', ...selection, expectedText: originalText }, 409);
    await f.save();
    await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
    const before = await f.status();
    assert.equal(before.record, null);
    assert.equal(before.remote?.exists, false);
    await f.json({ operation: 'importOpenViking', ...selection, expectedText: 'stale' }, 409);
    assert.ok(f.upstream.requests.every((request) => request.path === '/api/v1/fs/stat'));

    f.upstream.task = 'running';
    const accepted = await f.start();
    assert.equal(accepted.skipped, false);
    assert.equal(accepted.record?.attempt, 1);
    const indexing = await f.waitFor('running', 'indexing');
    await f.waitForTask();
    const duplicate = await f.start();
    assert.equal(duplicate.skipped, true);
    assert.equal(duplicate.record?.id, indexing.id);
    assert.equal(duplicate.record?.state, 'running', 'A running index task cannot report success');
    assert.equal(duplicate.record?.phase, 'indexing');
    assert.equal(f.upstream.indexes.length, 1);
    assert.deepEqual(f.upstream.current.get(indexing.originalUri), Buffer.from(originalText));
    assert.equal(indexing.hash, createHash('sha256').update(originalText).digest('hex'));
    assert.equal(f.upstream.indexes[0].uri, indexing.indexedUri);
    const indexed = String(f.upstream.indexes[0].content);
    assert.ok(indexed.includes(originalText));
    assert.equal(indexed, originalText);
    assert.equal(indexing.originalUri, indexing.indexedUri);
    assert.equal(await readFile(f.file, 'utf8'), originalText);
    f.upstream.task = 'completed';
    const first = await f.waitFor('succeeded');
    assert.equal(first.error, null);
    assert.ok(f.upstream.taskPolls > 0, 'Success must wait for the upstream task');
    const requests = f.upstream.requests.length;
    const skipped = await f.start();
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.record?.id, first.id);
    assert.deepEqual(
      f.upstream.requests.slice(requests).map((r) => r.path),
      ['/api/v1/content/download'],
    );

    const nextText = originalText.replace('原文', '第二版');
    await writeFile(f.file, nextText);
    assert.equal((await f.status()).record, null);
    f.upstream.task = 'failed';
    const next = await f.start(nextText);
    assert.equal(next.skipped, false);
    const failed = await f.waitFor('failed');
    assert.equal(failed.error, 'OV_INDEX_FAILED');
    assert.notEqual(failed.id, first.id);
    assert.notEqual(failed.hash, first.hash);
    assert.equal(failed.originalUri, first.originalUri);
    assert.equal(failed.indexedUri, first.indexedUri);
    assert.equal(failed.attempt, 1);
    assert.deepEqual(f.upstream.current.get(first.originalUri), Buffer.from(nextText));
    assert.deepEqual(f.upstream.current.get(failed.originalUri), Buffer.from(nextText));

    f.upstream.task = 'completed';
    const retried = await f.start(nextText);
    assert.equal(retried.skipped, false);
    assert.equal(retried.record?.id, failed.id);
    assert.equal(retried.record?.attempt, 2);
    const completed = await f.waitFor('succeeded');
    assert.equal(completed.attempt, 2);
    assert.equal(completed.originalUri, failed.originalUri);
    assert.equal(completed.error, null);
    assert.equal(f.upstream.current.size, 1, 'Remote has only the current document');
    assert.equal(f.upstream.batches.length, 3);
    assert.equal(f.upstream.indexes.length, 3);
    assert.deepEqual(f.upstream.current.get(first.originalUri), Buffer.from(nextText));
    assert.deepEqual(f.upstream.current.get(completed.originalUri), Buffer.from(nextText));
    assert.equal(await readFile(f.file, 'utf8'), nextText);
  },
);

test(
  'OpenViking shutdown interrupts indexing and restart recovers the receipt for retry',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    f.upstream.auth = 'apiKey';
    const saved = await f.save({ ...f.settings, authMode: 'apiKey', apiKey: secret });
    await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
    f.upstream.task = 'running';
    const accepted = await f.start();
    assert.equal(accepted.skipped, false);
    const running = await f.waitFor('running', 'indexing');
    await f.waitForTask();
    assert.equal(running.attempt, 1);
    assert.equal(f.upstream.indexes.length, 1);
    const { requestsAtStop } = await f.restart();
    const restored = await f.readSettings();
    assert.equal(restored.configured, true);
    assert.equal(restored.hasApiKey, true);
    assert.deepEqual(restored.settings, saved.settings);
    assert.notEqual(restored.revision, saved.revision);
    const interrupted = await f.waitFor('interrupted');
    assert.equal(interrupted.id, running.id);
    assert.equal(interrupted.hash, running.hash);
    assert.equal(interrupted.originalUri, running.originalUri);
    assert.equal(interrupted.indexedUri, running.indexedUri);
    assert.equal(interrupted.attempt, 1);
    assert.equal(interrupted.error, 'OV_INTERRUPTED');
    assert.equal(
      f.upstream.requests.length,
      requestsAtStop + 2,
      'Restart may inspect the file but must not silently resume remote work',
    );

    f.upstream.task = 'completed';
    const retried = await f.start();
    assert.equal(retried.skipped, false);
    assert.equal(retried.record?.id, running.id);
    assert.equal(retried.record?.attempt, 2);
    const succeeded = await f.waitFor('succeeded');
    assert.equal(succeeded.error, null);
    assert.equal(succeeded.attempt, 2);
    assert.equal(succeeded.originalUri, running.originalUri);
    assert.equal(f.upstream.current.size, 1);
    assert.equal(f.upstream.batches.length, 1, 'Restart must resume the existing indexing task');
    assert.equal(f.upstream.indexes.length, 1);
    assert.deepEqual(f.upstream.current.get(succeeded.originalUri), Buffer.from(originalText));
    assert.equal(await readFile(f.file, 'utf8'), originalText);
  },
);

test(
  'OpenViking original download mismatch fails the receipt before indexing',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.save();
    await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
    f.upstream.corruptDownload = true;
    const accepted = await f.start();
    assert.equal(accepted.skipped, false);
    const failed = await f.waitFor('failed');
    assert.equal(failed.id, accepted.record?.id);
    assert.equal(failed.error, 'OV_ORIGINAL_MISMATCH');
    assert.equal(failed.attempt, 1);
    assert.equal(f.upstream.batches.length, 1);
    assert.equal(f.upstream.indexes.length, 1);
    assert.equal(f.upstream.taskPolls, 0);
    assert.equal(
      f.upstream.requests.some(({ path }) => path === '/api/v1/content/download'),
      true,
    );
    assert.deepEqual((await f.status()).record, failed);
    assert.deepEqual(f.upstream.current.get(failed.originalUri), Buffer.from(originalText));
    assert.equal(await readFile(f.file, 'utf8'), originalText);
  },
);

for (const sample of [
  { path: 'query.sql', text: "-- 原始查询\r\nSELECT '你好', 1;\r\n" },
  { path: 'config.yaml', text: '# 原始配置\r\nname: "你好"\r\nitems:\r\n  - one\r\n' },
]) {
  test(
    `OpenViking preserves ${sample.path} bytes in the current project file`,
    { timeout: 20_000 },
    async (t) => {
      const f = await fixture(t, sample);
      await f.save();
      await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
      const accepted = await f.start();
      assert.equal(accepted.skipped, false);
      const succeeded = await f.waitFor('succeeded');
      assert.equal(succeeded.error, null);
      assert.equal(succeeded.path, `docs/guide/${sample.path}`);
      assert.equal(succeeded.hash, createHash('sha256').update(sample.text).digest('hex'));
      assert.ok(succeeded.originalUri.endsWith('/' + sample.path));
      assert.deepEqual(f.upstream.current.get(succeeded.originalUri), Buffer.from(sample.text));
      assert.deepEqual(await readFile(f.file), Buffer.from(sample.text));
      assert.equal(f.upstream.indexes.length, 1);
      assert.equal(f.upstream.indexes[0].uri, succeeded.indexedUri);
      assert.equal(f.upstream.indexes[0].content, sample.text);
      assert.ok(f.upstream.taskPolls > 0);
    },
  );
}

test(
  'OpenViking management saves redact model credentials and merge each secret independently',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const saved = await f.save({ ...f.settings, apiKey: secret, management: f.management });
    assert.equal(saved.hasApiKey, true);
    assert.equal(saved.hasEmbeddingApiKey, true);
    assert.equal(saved.hasVlmApiKey, true);
    const publicManagement = saved.settings.management;
    assert.ok(publicManagement);
    assert.deepEqual(Object.keys(publicManagement).sort(), [
      'embedding',
      'mode',
      'port',
      'pythonPath',
      'vlm',
    ]);
    assert.equal(f.writes.at(-2)?.openViking?.management?.embedding.model, 'test-embedding');
    assert.equal(f.writes.at(-2)?.openViking?.management?.vlm.model, 'test-vlm');
    assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
    assert.equal(f.config().openViking?.management?.vlmApiKey, '');

    const retained = await f.save({
      ...saved.settings,
      management: {
        ...publicManagement,
        embeddingApiKey: '',
        vlmApiKey: '',
        port: 1944,
      },
    });
    assert.equal(retained.hasEmbeddingApiKey, true);
    assert.equal(retained.hasVlmApiKey, true);
    assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
    assert.equal(f.config().openViking?.management?.vlmApiKey, '');
    assert.notEqual(retained.revision, saved.revision);
    assert.deepEqual(
      await f.json(
        { operation: 'saveOpenViking', settings: saved.settings, expectedRevision: saved.revision },
        409,
      ),
      { error: 'SETTINGS_CONFLICT' },
    );
    assert.deepEqual(await f.readSettings(), retained);

    const changed = await f.save({
      ...retained.settings,
      management: {
        ...publicManagement,
        embeddingApiKey: replacementEmbeddingSecret,
        clearVlmApiKey: true,
      },
    });
    assert.equal(changed.hasEmbeddingApiKey, true);
    assert.equal(changed.hasVlmApiKey, false);
    assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
    assert.equal(f.config().openViking?.management?.vlmApiKey, '');
    assert.equal(
      f.config().openViking?.apiKey,
      '',
      'A port change must not transfer the service key',
    );

    const beforeBasic = f.config().openViking;
    const basic = parseSettings(await f.json({ operation: 'readSettings' }));
    await f.json({
      operation: 'saveSettings',
      expected: basic,
      settings: { ...basic, defaultUsername: 'model-user' },
    });
    assert.deepEqual(f.config().openViking, beforeBasic);
    assert.deepEqual(await f.readSettings(), changed);

    f.failConfigWrite(true);
    await f.json(
      {
        operation: 'saveOpenViking',
        expectedRevision: changed.revision,
        settings: { ...changed.settings, management: f.management },
      },
      409,
    );
    const committed = await f.readSettings();
    assert.equal(committed.hasVlmApiKey, true);
    assert.notEqual(committed.revision, changed.revision);
    assert.deepEqual(f.config().openViking, beforeBasic);
    f.failConfigWrite(false);
    const cleared = await f.save({
      ...changed.settings,
      management: {
        ...publicManagement,
        clearEmbeddingApiKey: true,
      },
    });
    assert.equal(cleared.hasEmbeddingApiKey, false);
    assert.equal(cleared.hasVlmApiKey, true);
    assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
    assert.equal(f.config().openViking?.management?.vlmApiKey, '');
    assert.equal(f.upstream.requests.length, 0, 'Saving model config must not contact a service');
  },
);

test(
  'OpenViking connection center commands reject extra authority and remote mode cannot start a process',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    for (const operation of [
      'runtimeOpenViking',
      'startOpenViking',
      'stopOpenViking',
      'openVikingModels',
    ]) {
      await f.json({ operation, pythonPath: 'untrusted-python', port: 9999 }, 400);
    }
    await f.json(
      { operation: 'doctorOpenViking', settings: f.settings, management: f.management },
      400,
    );
    await f.json({ operation: 'startOpenViking' }, 409);
    await f.save({ ...f.settings, management: { ...f.management, mode: 'remote' } });
    assert.deepEqual(await f.json({ operation: 'startOpenViking' }, 409), {
      error: 'OV_MANAGED_REQUIRED',
    });
    const stopped = parseRuntime(await f.json({ operation: 'stopOpenViking' }));
    assert.equal(stopped.running, false);
    assert.equal(stopped.starting, false);
    assert.ok(f.upstream.requests.every((r) => r.path === '/api/v1/admin/configuration'));
  },
);

test(
  'OpenViking doctor probes remote service readiness without saving its draft',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    const initial = await f.readSettings();
    const draft = { ...f.settings, management: { ...f.management, mode: 'remote' as const } };
    const healthy = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings: draft }));
    assert.equal(healthy.ok, true);
    assert.deepEqual(healthy.checks, [
      { id: 'health', ok: true },
      { id: 'ready', ok: true },
      { id: 'initialized', ok: true },
    ]);
    f.upstream.ready = false;
    const unready = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings: draft }));
    assert.equal(unready.ok, false);
    assert.equal(unready.checks.find((check) => check.id === 'ready')?.ok, false);
    assert.equal(f.upstream.modelCalls.length, 0);
    assert.deepEqual(await f.readSettings(), initial);
  },
);

test(
  'OpenViking managed doctor tests embedding, text and vision through owned HTTP endpoints',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const initial = await f.readSettings();
    const settings = { ...f.settings, management: f.management };
    const healthy = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings }));
    assert.equal(healthy.ok, true);
    assert.deepEqual(
      new Set(healthy.checks.map((check) => check.id)),
      new Set(['health', 'ready', 'initialized', 'embedding-model', 'text-model', 'vision-model']),
    );
    for (const check of healthy.checks) assert.equal(check.ok, true, check.id);
    assert.equal(f.upstream.modelCalls.length, 3);
    assert.deepEqual(await f.readSettings(), initial);
    for (const id of ['embedding-model', 'text-model', 'vision-model'] as const) {
      f.upstream.modelFailure = id;
      const result = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings }));
      assert.equal(result.ok, false);
      const failed = result.checks.find((check) => check.id === id);
      assert.ok(failed);
      assert.equal(failed.ok, false);
      assert.ok(failed.code, 'Model failures must have a classified code');
      assert.deepEqual(await f.readSettings(), initial);
    }
    f.upstream.modelFailure = null;
    for (const vector of [
      [0.1, 0.2],
      [0.1, null, 0.3],
      [0.1, 'bad', 0.3],
    ]) {
      f.upstream.embeddingVector = vector;
      const invalid = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings }));
      assert.equal(invalid.ok, false);
      const embedding = invalid.checks.find((check) => check.id === 'embedding-model');
      assert.equal(embedding?.ok, false, 'Dimension and numeric values must be validated');
      assert.ok(embedding?.code);
    }
    f.upstream.embeddingVector = [0.1, 0.2, 0.3];
    f.upstream.nonFiniteEmbedding = true;
    const nonFinite = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings }));
    assert.equal(nonFinite.ok, false);
    assert.equal(nonFinite.checks.find((check) => check.id === 'embedding-model')?.ok, false);
    f.upstream.nonFiniteEmbedding = false;
    assert.equal(parseDoctor(await f.json({ operation: 'doctorOpenViking', settings })).ok, true);
    assert.deepEqual(await f.readSettings(), initial);
  },
);

test(
  'OpenViking model catalog lists Host provider models without calling a live model',
  { timeout: 20_000 },
  async (t) => {
    const listed: string[] = [];
    const f = await fixture(t, undefined, {
      llm: {
        listProviders: () => [{ id: 'test-provider', name: 'Owned test provider' }],
        async listModels(provider) {
          listed.push(provider);
          return [
            { provider, id: 'vision-model', name: 'Vision', inputModalities: ['text', 'image'] },
            { provider, id: 'text-model', name: 'Text', inputModalities: ['text'] },
            { provider, id: 'unknown-model', name: 'Unknown' },
          ];
        },
        async prepareCall() {
          assert.fail('Catalog enumeration must not invoke a model');
        },
      },
    });
    const models = parseGeneralModels(await f.json({ operation: 'openVikingModels' }));
    assert.deepEqual(listed, ['test-provider']);
    assert.deepEqual(
      models.map((model) => ({ ...model })).sort((a, b) => a.model.localeCompare(b.model)),
      [
        {
          providerId: 'test-provider',
          providerName: 'Owned test provider',
          model: 'text-model',
          visionSupported: false,
        },
        {
          providerId: 'test-provider',
          providerName: 'Owned test provider',
          model: 'unknown-model',
          visionSupported: null,
        },
        {
          providerId: 'test-provider',
          providerName: 'Owned test provider',
          model: 'vision-model',
          visionSupported: true,
        },
      ],
    );
    assert.equal(f.upstream.requests.length, 0);
  },
);

test(
  'OpenViking general-model diagnostics still check embedding when the Host provider is missing',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    const initial = await f.readSettings();
    const settings = {
      ...f.settings,
      management: {
        ...f.management,
        vlm: { ...f.management.vlm, source: 'general' as const, providerId: 'missing-provider' },
      },
    };
    const result = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings }));
    assert.equal(result.ok, false);
    assert.equal(result.checks.find((check) => check.id === 'embedding-model')?.ok, true);
    for (const id of ['text-model', 'vision-model']) {
      const failed = result.checks.find((check) => check.id === id);
      assert.ok(failed);
      assert.equal(failed.ok, false);
      assert.ok(failed.code);
    }
    assert.equal(
      f.upstream.modelCalls.filter((call) => call.path.endsWith('/embeddings')).length,
      1,
    );
    assert.equal(
      f.upstream.modelCalls.filter((call) => call.path.endsWith('/chat/completions')).length,
      0,
    );
    assert.deepEqual(await f.readSettings(), initial);
  },
);

test(
  'OpenViking owns managed Python startup, config secrets, stop and Host shutdown',
  { timeout: 60_000 },
  async (t) => {
    const f = await fixture(t);
    const python = process.env.DEVDOC_TEST_PYTHON ?? 'python';
    const pythonHome = join(f.profileDir, 'owned-python');
    // A test-only venv makes -I imports deterministic without installing or using OpenViking.
    await runFile(python, ['-m', 'venv', '--without-pip', pythonHome], {
      windowsHide: true,
      timeout: 20_000,
    });
    const pythonPath = join(
      pythonHome,
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    );
    const { stdout } = await runFile(
      pythonPath,
      ['-I', '-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'],
      {
        windowsHide: true,
        timeout: 5000,
      },
    );
    const site = stdout.trim();
    assert.ok(
      site.startsWith(pythonHome),
      'Fake modules must stay in the owned Python environment',
    );
    const moduleDir = join(site, 'openviking_cli');
    const metadata = join(site, 'openviking-0.0.0.dist-info');
    await mkdir(moduleDir, { recursive: true });
    await mkdir(metadata, { recursive: true });
    await writeFile(join(moduleDir, '__init__.py'), '');
    await writeFile(
      join(metadata, 'METADATA'),
      'Metadata-Version: 2.1\nName: openviking\nVersion: 0.0.0\n',
    );
    await writeFile(
      join(moduleDir, 'server_bootstrap.py'),
      `import argparse
import hashlib
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--config', required=True)
parser.add_argument('--host', required=True)
parser.add_argument('--port', type=int, required=True)
args = parser.parse_args()
assert args.host == '127.0.0.1'
config = json.loads(Path(args.config).read_text(encoding='utf-8'))
assert config['embedding']['dense']['api_key'] == '\${DEVDOC_OV_EMBEDDING_KEY}'
assert config['vlm']['api_key'] == '\${DEVDOC_OV_VLM_KEY}'
receipt = {'pid': os.getpid(), 'config': args.config, 'port': args.port,
    'embeddingKeyHash': hashlib.sha256(os.environ['DEVDOC_OV_EMBEDDING_KEY'].encode()).hexdigest(),
    'vlmKeyHash': hashlib.sha256(os.environ['DEVDOC_OV_VLM_KEY'].encode()).hexdigest()}
Path('owned-child.json').write_text(json.dumps(receipt), encoding='utf-8')

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        payload = json.dumps({'status': 'ready'}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(payload)
    def log_message(self, *args):
        pass

HTTPServer((args.host, args.port), Handler).serve_forever()
`,
    );
    const portReservation = createServer();
    const localUrl = await listen(portReservation);
    await closeServer(portReservation);
    const port = Number(new URL(localUrl).port);
    await f.save({ ...f.settings, management: { ...f.management, pythonPath, port } });
    const before = parseRuntime(await f.json({ operation: 'runtimeOpenViking' }));
    assert.equal(before.running, false);
    assert.equal(before.starting, false);
    assert.equal(before.version, '0.0.0');
    assert.equal(before.pythonPath, pythonPath);
    const root = join(f.profileDir, 'dev-doc/openviking');
    assert.equal(before.rootDir, root);
    const waitForRuntime = async () => {
      const deadline = Date.now() + 10_000;
      let last;
      do {
        last = parseRuntime(await f.json({ operation: 'runtimeOpenViking' }));
        if (last.running) return last;
        assert.equal(last.error, null, JSON.stringify(last));
        await setTimeout(25);
      } while (Date.now() < deadline);
      assert.fail(`Managed startup timed out: ${JSON.stringify(last)}`);
    };
    const start = parseRuntime(await f.json({ operation: 'startOpenViking' }));
    assert.equal(start.starting, true);
    const running = await waitForRuntime();
    assert.equal(running.starting, false);
    await f.json({ operation: 'startOpenViking' }, 429);
    const receipt = object(JSON.parse(await readFile(join(root, 'owned-child.json'), 'utf8')));
    assert.equal(typeof receipt.pid, 'number');
    assert.equal(receipt.port, port);
    assert.equal(
      receipt.embeddingKeyHash,
      createHash('sha256').update(embeddingSecret).digest('hex'),
    );
    assert.equal(receipt.vlmKeyHash, createHash('sha256').update(vlmSecret).digest('hex'));
    const configText = await readFile(join(root, 'ov.conf'), 'utf8');
    assert.ok(configText.includes('${DEVDOC_OV_EMBEDDING_KEY}'));
    assert.ok(configText.includes('${DEVDOC_OV_VLM_KEY}'));
    for (const key of [embeddingSecret, vlmSecret]) assert.ok(!configText.includes(key));
    const stopped = parseRuntime(await f.json({ operation: 'stopOpenViking' }));
    assert.equal(stopped.running, false);
    assert.equal(stopped.starting, false);
    assert.equal(stopped.error, null);
    assert.throws(() => process.kill(Number(receipt.pid), 0), { code: 'ESRCH' });
    assert.equal(parseRuntime(await f.json({ operation: 'stopOpenViking' })).running, false);
    await assert.rejects(fetch(`${localUrl}/ready`, { signal: AbortSignal.timeout(1000) }));

    await f.json({ operation: 'startOpenViking' });
    await waitForRuntime();
    const second = object(JSON.parse(await readFile(join(root, 'owned-child.json'), 'utf8')));
    assert.notEqual(second.pid, receipt.pid);
    await f.restart();
    assert.throws(() => process.kill(Number(second.pid), 0), { code: 'ESRCH' });
    const after = parseRuntime(await f.json({ operation: 'runtimeOpenViking' }));
    assert.equal(after.running, false);
    assert.equal(after.starting, false);
    await assert.rejects(fetch(`${localUrl}/ready`, { signal: AbortSignal.timeout(1000) }));
  },
);

test(
  'OpenViking general-model doctor routes text and images through owned Host services',
  { timeout: 30_000 },
  async (t) => {
    const calls: { provider: string; model: string; hasImage: boolean }[] = [];
    let imagesSaved = 0;
    const f = await fixture(t, undefined, {
      llm: {
        listProviders: () => [{ id: 'owned-provider', name: 'Owned provider' }],
        async listModels(provider) {
          return [
            {
              provider,
              id: 'owned-vision',
              name: 'Owned vision',
              inputModalities: ['text', 'image'],
            },
          ];
        },
        async prepareCall(config, signal) {
          assert.ok(signal);
          assert.equal(signal.aborted, false);
          return {
            config,
            inputModalities: ['text', 'image'],
            async *stream(options): AsyncIterable<HostStreamChunk> {
              assert.ok(options.signal);
              assert.equal(options.signal.aborted, false);
              calls.push({
                provider: options.provider,
                model: options.model,
                hasImage: options.messages.some((message) =>
                  message.content.some((part) => part.type === 'image'),
                ),
              });
              yield { type: 'block-start', index: 0, blockType: 'text' };
              yield { type: 'text-delta', index: 0, text: 'OK' };
              yield { type: 'finish', reason: { kind: 'stop' } };
            },
          };
        },
      },
      attachments: {
        async saveImages(inputs) {
          imagesSaved += inputs.length;
          return inputs.map((input): HostImageRef => {
            assert.equal(input.mediaType, 'image/png');
            assert.ok(input.data.byteLength > 0);
            return {
              attachmentId: brandString<HostImageRef['attachmentId']>('owned-image'),
              mediaType: input.mediaType,
              bytes: input.data.byteLength,
              width: 1,
              height: 1,
            };
          });
        },
      },
    });
    const initial = await f.readSettings();
    const settings = {
      ...f.settings,
      management: {
        ...f.management,
        vlm: {
          source: 'general' as const,
          model: 'owned-vision',
          apiBase: '',
          providerId: 'owned-provider',
        },
      },
    };
    const result = parseDoctor(await f.json({ operation: 'doctorOpenViking', settings }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.checks.length, 6);
    assert.deepEqual(
      calls.sort((a, b) => Number(a.hasImage) - Number(b.hasImage)),
      [
        { provider: 'owned-provider', model: 'owned-vision', hasImage: false },
        { provider: 'owned-provider', model: 'owned-vision', hasImage: true },
      ],
    );
    assert.equal(imagesSaved, 1);
    assert.equal(f.upstream.modelCalls.length, 1);
    assert.equal(f.upstream.modelCalls[0].path, '/models/v1/embeddings');
    assert.deepEqual(await f.readSettings(), initial);
  },
);

async function existingSource(f: Awaited<ReturnType<typeof fixture>>) {
  const root = join(f.profileDir, 'req-hub/openviking');
  await mkdir(root, { recursive: true });
  const path = join(root, 'ov.conf');
  const config = {
    server: { port: f.management.port },
    storage: { workspace: 'preserved' },
    embedding: {
      dense: {
        model: 'original',
        api_base: 'https://embedding.example/v1',
        api_key: '${EMBEDDING_KEY}',
        dimension: 1024,
      },
    },
    vlm: { model: 'req-hub-general', api_base: 'http://127.0.0.1:9876/v1', api_key: '${VLM_KEY}' },
  };
  await writeFile(
    join(root, '../config.json'),
    JSON.stringify({ ai: { selectedModel: 'qwen3.7-plus', selectedProvider: 'qwen' } }),
  );
  await writeFile(path, JSON.stringify(config));
  return { config, path };
}

test('OpenViking rejects linked configuration directories without reading their contents', async (t) => {
  const f = await fixture(t);
  const target = join(f.profileDir, 'linked-source');
  await mkdir(join(target, 'openviking'), { recursive: true });
  await writeFile(join(target, 'openviking/ov.conf'), '{}');
  await symlink(target, join(f.profileDir, 'req-hub'), 'junction');
  assert.deepEqual(await f.json({ operation: 'readOpenViking' }, 500), {
    error: 'OV_EXISTING_CONFIG_PATH_INVALID',
  });
  assert.equal(f.config().openViking, undefined);
  assert.equal(f.upstream.requests.length, 0);
});

for (const [content, code] of [
  ['x'.repeat(256 * 1024 + 1), 'OV_EXISTING_CONFIG_TOO_LARGE'],
  ['{', 'OV_EXISTING_CONFIG_INVALID'],
] as const) {
  test('OpenViking rejects ' + code, async (t) => {
    const f = await fixture(t);
    const { path } = await existingSource(f);
    await writeFile(path, content);
    assert.deepEqual(await f.json({ operation: 'readOpenViking' }, 500), { error: code });
    assert.equal(await readFile(path, 'utf8'), content);
  });
}
test('OpenViking reads the real file and resolves the general route on each open', async (t) => {
  const f = await fixture(t);
  const { path, config } = await existingSource(f);
  const initial = await f.readSettings();
  const m = initial.settings.management;
  assert.ok(m);
  assert.equal(m.vlm.model, 'qwen3.7-plus');
  assert.equal(m.vlm.providerId, 'qwen');
  assert.equal(m.mode, 'remote');
  const status = parseOpenVikingCheck(
    await f.json({ operation: 'testOpenViking', settings: initial.settings }),
  );
  assert.deepEqual(status, { health: true, ready: true, initialized: true, error: null });
  assert.equal(f.config().openViking, undefined);
  const saved = await f.save({
    ...initial.settings,
    management: { ...m, embedding: { ...m.embedding, model: 'changed' } },
  });
  config.embedding.dense.model = 'changed';
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
  assert.equal(f.config().openViking?.management?.embedding.model, '');
  config.embedding.dense.model = 'external';
  await writeFile(path, JSON.stringify(config));
  assert.deepEqual(
    await f.json(
      { operation: 'saveOpenViking', settings: saved.settings, expectedRevision: saved.revision },
      409,
    ),
    { error: 'SETTINGS_CONFLICT' },
  );
  assert.equal((await f.readSettings()).settings.management?.embedding.model, 'external');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
});
test('OpenViking doctor uses the running external service instead of a stale managed copy', async (t) => {
  const f = await fixture(t);
  const saved = await f.save({ ...f.settings, management: f.management });
  const { path, config } = await existingSource(f);
  const snapshot = await f.readSettings();
  assert.equal(snapshot.settings.management?.mode, 'remote');
  assert.equal(snapshot.settings.management?.embedding.model, 'original');
  assert.equal(snapshot.settings.management?.vlm.model, 'qwen3.7-plus');
  const result = parseDoctor(
    await f.json({
      operation: 'doctorOpenViking',
      settings: saved.settings,
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks, [
    { id: 'health', ok: true },
    { id: 'ready', ok: true },
    { id: 'initialized', ok: true },
  ]);
  assert.equal(f.upstream.modelCalls.length, 0);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
  await f.restart();
  assert.equal((await f.readSettings()).settings.management?.mode, 'remote');
  f.upstream.ready = false;
  const unready = parseDoctor(
    await f.json({
      operation: 'doctorOpenViking',
      settings: saved.settings,
    }),
  );
  assert.equal(unready.ok, false);
  assert.equal(unready.checks.find((check) => check.id === 'ready')?.ok, false);
  assert.equal(f.upstream.modelCalls.length, 0);
});

test('OpenViking switches back to a saved managed destination and reports occupied ports accurately', async (t) => {
  const f = await fixture(t);
  await f.save({ ...f.settings, management: f.management });
  const own = join(f.profileDir, 'dev-doc/openviking/ov.conf');
  const { path, config } = await existingSource(f);
  const snapshot = await f.readSettings();
  const unchanged = await readFile(own, 'utf8');
  assert.equal(snapshot.settings.management?.mode, 'remote');
  assert.deepEqual(
    await f.json(
      {
        operation: 'saveOpenViking',
        expectedRevision: snapshot.revision,
        settings: { ...snapshot.settings, management: f.management },
      },
      409,
    ),
    { error: 'OV_PORT_IN_USE' },
  );
  assert.equal(await readFile(own, 'utf8'), unchanged);
  const destination = object(JSON.parse(unchanged));
  destination.additional_setting = 'preserved';
  await writeFile(own, JSON.stringify(destination));
  const port = f.management.port === 1944 ? 1945 : 1944;
  assert.deepEqual(
    await f.json(
      {
        operation: 'saveOpenViking',
        expectedRevision: snapshot.revision,
        settings: { ...snapshot.settings, management: { ...f.management, port } },
      },
      409,
    ),
    { error: 'SETTINGS_CONFLICT' },
  );
  const saved = await f.save({
    ...snapshot.settings,
    management: { ...f.management, port },
  });
  assert.equal(saved.settings.management?.mode, 'managed');
  assert.equal(saved.settings.management?.port, port);
  const updated = object(JSON.parse(await readFile(own, 'utf8')));
  assert.equal(updated.additional_setting, 'preserved');
  assert.equal(object(updated.server).port, port);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
  await f.restart();
  assert.equal((await f.readSettings()).settings.management?.mode, 'managed');
});

for (const authMode of ['identity', 'apiKey'] as const) {
  test(`OpenViking ${authMode} uses saved identity for checks, uploads and reads`, async (t) => {
    const f = await fixture(t);
    assert.deepEqual(
      {
        account: (await f.readSettings()).settings.account,
        user: (await f.readSettings()).settings.user,
      },
      { account: 'java', user: 'java-user' },
    );
    f.upstream.auth = authMode;
    f.upstream.identity = { account: 'team-java', user: 'team-user' };
    const saved = await f.save({
      ...f.settings,
      ...f.upstream.identity,
      authMode,
      ...(authMode === 'apiKey' ? { apiKey: secret } : {}),
    });
    await f.restart();
    const restored = await f.readSettings();
    assert.equal(restored.settings.account, saved.settings.account);
    assert.equal(restored.settings.user, saved.settings.user);
    const check = parseOpenVikingCheck(
      await f.json({
        operation: 'testOpenViking',
        settings: restored.settings,
      }),
    );
    assert.equal(check.error, null);
    await f.start();
    const receipt = await f.waitFor('succeeded');
    assert.ok(f.upstream.requests.some((r) => r.path === '/api/v1/content/batch-write'));
    assert.ok(f.upstream.requests.some((r) => r.path === '/api/v1/content/download'));
    for (const request of f.upstream.requests) {
      assert.equal(request.account, 'team-java');
      assert.equal(request.user, 'team-user');
    }
    f.upstream.identity = { account: 'another-team', user: 'another-user' };
    await f.save({
      ...restored.settings,
      ...f.upstream.identity,
      ...(authMode === 'apiKey' ? { apiKey: secret } : {}),
    });
    assert.equal((await f.status()).record, null);
    await f.start();
    assert.notEqual((await f.waitFor('succeeded')).id, receipt.id);
    f.upstream.resolvedUser = 'wrong-user';
    const mismatch = parseOpenVikingCheck(
      await f.json({
        operation: 'testOpenViking',
        settings: (await f.readSettings()).settings,
      }),
    );
    assert.equal(mismatch.error, 'OV_IDENTITY_MISMATCH');
    assert.equal(mismatch.initialized, false);
    const writes = f.upstream.batches.length;
    await writeFile(f.file, originalText + '\nidentity mismatch');
    await f.start(originalText + '\nidentity mismatch');
    assert.equal((await f.waitFor('failed')).error, 'OV_IDENTITY_MISMATCH');
    assert.equal(f.upstream.batches.length, writes);
  });
}

test('OpenViking publishes dated project files, updates current content and protects external edits', async (t) => {
  const samples = JSON.parse(
    await readFile(join(process.cwd(), 'tests/fixtures/openviking-contract.json'), 'utf8'),
  );
  const f = await fixture(t);
  // An old resource-root setting must never redirect document publication into standards.
  await f.save({ ...f.settings, rootUri: 'viking://resources/development-standards' });
  for (const sample of samples.publication) {
    await runFile('git', ['symbolic-ref', 'HEAD', 'refs/heads/' + sample.branch], {
      cwd: f.workspace,
      windowsHide: true,
    });
    const file = join(f.workspace, 'docs', sample.directory, sample.path);
    await mkdir(join(file, '..'), { recursive: true });
    const selected = { ...selection, directory: sample.directory, path: sample.path };
    const start = async (text: string) =>
      parseImportStatus(
        await f.json({ operation: 'importOpenViking', ...selected, expectedText: text }),
      );
    const wait = async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const r = parseImportSnapshot(
          await f.json({ operation: 'openVikingStatus', ...selected }),
        ).record;
        if (r && ['succeeded', 'failed'].includes(r.state)) return r;
        await setTimeout(25);
      }
      assert.fail('publication timed out');
    };
    for (const field of ['workspaceName', 'date', 'targetUri']) {
      await f.json(
        { operation: 'importOpenViking', ...selected, expectedText: '', [field]: 'injected' },
        400,
      );
    }
    await writeFile(file, 'first\r\n');
    const first = await start('first\r\n');
    assert.equal(first.record?.indexedUri, sample.uri);
    assert.equal((await wait()).state, 'succeeded');
    assert.deepEqual(f.upstream.current.get(sample.uri), Buffer.from('first\r\n'));
    assert.equal(first.record?.originalUri, sample.uri);
    await writeFile(file, 'second\n');
    f.upstream.task = 'running';
    await start('second\n');
    const deadline = Date.now() + 10000;
    while (f.upstream.current.get(sample.uri)?.toString() !== 'second\n') {
      if (Date.now() > deadline) assert.fail('second publication not accepted');
      await setTimeout(25);
    }
    await writeFile(file, 'concurrent\n');
    assert.deepEqual(
      await f.json(
        { operation: 'importOpenViking', ...selected, expectedText: 'concurrent\n' },
        429,
      ),
      { error: 'OV_BUSY' },
    );
    await writeFile(file, 'second\n');
    f.upstream.task = 'completed';
    assert.equal((await wait()).state, 'succeeded');
    await writeFile(file, 'first\r\n');
    assert.equal((await start('first\r\n')).skipped, false);
    assert.equal((await wait()).state, 'succeeded');
    assert.equal(f.upstream.current.get(sample.uri)?.toString(), 'first\r\n');
    await writeFile(file, 'third\n');
    f.upstream.changeBeforePublish = true;
    await start('third\n');
    assert.equal((await wait()).error, 'OV_CONFLICT');
    assert.equal(f.upstream.current.get(sample.uri)?.toString(), 'external edit');
  }
  assert.ok(
    [...f.upstream.current.keys()].every((uri) =>
      uri.startsWith('viking://resources/dev-doc/current/projects/'),
    ),
  );
  assert.ok([...f.upstream.current.keys()].every((uri) => !uri.includes('development-standards')));
  await runFile('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], {
    cwd: f.workspace,
    windowsHide: true,
  });
  assert.deepEqual(
    await f.json({ operation: 'importOpenViking', ...selection, expectedText: originalText }, 409),
    { error: 'OV_BRANCH_DATE_REQUIRED' },
  );
});

test('connection-only deployments read remote models in settings without changing the import target', async (t) => {
  const f = await fixture(t);
  await f.save();
  f.upstream.file = JSON.stringify({
    embedding: { dense: { model: 'remote' } },
    vlm: { source: 'general', model: 'external-general' },
  });
  await f.json({ operation: 'readOpenViking', purpose: 'connection' });
  assert.equal(f.upstream.requests.length, 0);
  const actual = await f.readSettings();
  assert.equal(actual.settings.management?.embedding.model, 'remote');
  assert.equal(actual.settings.management?.vlm.model, 'external-general');
  assert.equal(f.upstream.revision, 1);
  assert.equal(f.config().openViking?.management, undefined);
});

test('managed general route and legacy environment keys survive clearing model copies', async (t) => {
  const f = await fixture(t);
  const management = {
    ...f.management,
    vlm: { source: 'general' as const, model: 'selected', apiBase: '', providerId: 'dsh' },
    vlmApiKey: '',
  };
  const saved = await f.save({ ...f.settings, management });
  assert.deepEqual(saved.settings.management?.vlm, management.vlm);
  assert.equal(f.config().openViking?.management?.vlm.model, '');
  await f.restart();
  assert.deepEqual((await f.readSettings()).settings.management?.vlm, management.vlm);
  const root = join(f.profileDir, 'dev-doc/openviking');
  await rm(join(root, 'runtime-bindings.json'));
  f.setProject({
    ...defaultManagement,
    port: f.management.port,
    embedding: { ...defaultManagement.embedding, dimension: 2048 },
    embeddingApiKey: embeddingSecret,
  });
  const migrated = await f.readSettings();
  assert.equal(migrated.hasEmbeddingApiKey, true);
  assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
  await f.restart();
  assert.equal((await f.readSettings()).hasEmbeddingApiKey, true);
});

test('managed settings backfill only once and survive project cleanup and restart', async (t) => {
  const f = await fixture(t);
  f.setProject(f.management);
  const path = join(f.profileDir, 'dev-doc/openviking/ov.conf');
  const readOnly = parseOpenVikingSettings(
    await f.json({ operation: 'readOpenViking', purpose: 'connection' }),
  );
  assert.equal(readOnly.settings.management?.embedding.model, '');
  assert.equal(f.writes.length, 0);
  const saved = await f.readSettings();
  assert.deepEqual(saved.settings.management?.embedding, f.management.embedding);
  assert.deepEqual(saved.settings.management?.vlm, f.management.vlm);
  assert.equal(f.config().openViking?.management?.embedding.dimension, undefined);
  assert.equal(f.config().openViking?.management?.vlm.model, '');
  assert.ok(!JSON.stringify(f.config()).includes(embeddingSecret));
  const content = await readFile(path, 'utf8');
  assert.ok(!content.includes(embeddingSecret));
  assert.equal(JSON.parse(content).embedding.dense.model, 'test-embedding');
  await f.restart();
  const restored = await f.readSettings();
  assert.equal(restored.hasEmbeddingApiKey, true);
  assert.equal(restored.hasVlmApiKey, true);
  assert.equal(f.writes.length, 1);
  const doc = JSON.parse(content);
  doc.embedding.dense.api_base = 'https://changed.invalid/v1';
  await writeFile(path, JSON.stringify(doc));
  assert.equal((await f.readSettings()).hasEmbeddingApiKey, false);
  await rm(path);
  const blank = await f.readSettings();
  assert.deepEqual(blank.settings.management?.embedding, defaultManagement.embedding);
  assert.deepEqual(blank.settings.management?.vlm, defaultManagement.vlm);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('OpenViking reconciles independent groups, preserves partial groups and never resurrects cleared copies', async (t) => {
  const f = await fixture(t);
  const project = { ...f.management, mode: 'remote' as const };
  const embedding = { dense: { model: 'external', extra: 7 }, sparse: { custom: true } };
  f.upstream.file = JSON.stringify({ embedding, other: 123 });
  f.setProject(project);
  const first = await f.readSettings();
  assert.deepEqual(first.settings.management?.embedding, { model: 'external', apiBase: '' });
  assert.equal(first.hasEmbeddingApiKey, false);
  assert.deepEqual(first.settings.management?.vlm, project.vlm);
  const file = JSON.parse(f.upstream.file);
  assert.deepEqual(file.embedding, embedding);
  assert.equal(file.other, 123);
  assert.equal(file.vlm.api_key, vlmSecret);
  assert.equal(f.config().openViking?.management?.embedding.model, '');
  assert.equal(f.config().openViking?.management?.vlm.model, '');
  assert.deepEqual(await f.readSettings(), first);
  assert.equal(f.upstream.revision, 2);
  f.setProject(project);
  const vlm = { model: 'external-vision', api_base: 'https://example.org/v1', extra: true };
  f.upstream.file = JSON.stringify({ vlm });
  f.upstream.revision++;
  const second = await f.readSettings();
  assert.equal(second.settings.management?.vlm.model, 'external-vision');
  assert.deepEqual(JSON.parse(f.upstream.file).vlm, vlm);
  assert.deepEqual(second.settings.management?.embedding, project.embedding);
  f.upstream.file = '{}';
  f.upstream.revision++;
  const blank = await f.readSettings();
  assert.deepEqual(blank.settings.management?.embedding, defaultManagement.embedding);
  assert.deepEqual(blank.settings.management?.vlm, defaultManagement.vlm);
  assert.equal(f.upstream.file, '{}');
});

test('invalid and read-only OV sources cannot erase the only project copy or be overwritten on recovery', async (t) => {
  const f = await fixture(t);
  f.setProject({ ...f.management, mode: 'remote' });
  f.upstream.file = '{';
  await f.json({ operation: 'readOpenViking' }, 500);
  assert.equal(f.upstream.file, '{');
  f.upstream.file = '{}';
  f.upstream.writable = false;
  await f.json({ operation: 'readOpenViking' }, 403);
  const actual = parseOpenVikingSettings(
    await f.json({ operation: 'readOpenViking', purpose: 'recovery' }),
  );
  assert.equal(actual.settings.management?.embedding.model, '');
  assert.equal(f.config().openViking?.management?.embedding.model, 'test-embedding');
  assert.equal(f.writes.length, 0);
  assert.equal(f.upstream.file, '{}');
});

test('a read-only missing group retains only that project group', async (t) => {
  const f = await fixture(t);
  f.setProject({ ...f.management, mode: 'remote' });
  f.upstream.file = JSON.stringify({ vlm: { model: 'remote-vision' } });
  f.upstream.writable = false;
  await f.json({ operation: 'readOpenViking' }, 403);
  assert.equal(f.config().openViking?.management?.vlm.model, '');
  assert.equal(f.config().openViking?.management?.vlmApiKey, '');
  assert.equal(f.config().openViking?.management?.embedding.model, 'test-embedding');
  assert.equal(f.config().openViking?.management?.embeddingApiKey, embeddingSecret);
  f.upstream.writable = true;
  const result = await f.readSettings();
  assert.equal(result.settings.management?.vlm.model, 'remote-vision');
  assert.equal(result.settings.management?.embedding.model, 'test-embedding');
  assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
});

test('remote write followed by project failure can read the committed target without another write', async (t) => {
  const f = await fixture(t);
  const initial = await f.readSettings();
  f.failConfigWrite(true);
  assert.deepEqual(
    await f.json(
      {
        operation: 'saveOpenViking',
        settings: { ...f.settings, management: { ...f.management, mode: 'remote' } },
        expectedRevision: initial.revision,
      },
      409,
    ),
    { error: 'OV_CONFIGURATION_PARTIAL' },
  );
  const actual = parseOpenVikingSettings(
    await f.json({ operation: 'readOpenViking', purpose: 'recovery' }),
  );
  assert.equal(actual.settings.management?.embedding.model, 'test-embedding');
  assert.equal(f.upstream.revision, 2);
  assert.equal(f.config().openViking, undefined);
});

test('first remote save preserves an unseen group and existing service credentials', async (t) => {
  const f = await fixture(t);
  const vlm = { model: 'external-vision', api_base: 'https://example.org/v1', api_key: vlmSecret };
  f.upstream.file = JSON.stringify({
    vlm,
    embedding: {
      dense: {
        api_base: f.management.embedding.apiBase,
        model: 'original',
        api_key: embeddingSecret,
      },
    },
  });
  const saved = await f.save({
    ...f.settings,
    management: {
      ...defaultManagement,
      mode: 'remote',
      embedding: f.management.embedding,
    },
  });
  assert.deepEqual(JSON.parse(f.upstream.file).vlm, vlm);
  assert.equal(saved.settings.management?.vlm.model, 'external-vision');
  assert.equal(saved.hasEmbeddingApiKey, true);
  assert.equal(saved.hasVlmApiKey, true);
  assert.ok(!JSON.stringify(f.writes).includes(embeddingSecret));
  assert.ok(!JSON.stringify(f.writes).includes(vlmSecret));
});

test('OpenViking remote admin writes with revision, rereads and rejects read-only saves', async (t) => {
  const f = await fixture(t);
  const saved = await f.save({ ...f.settings, management: { ...f.management, mode: 'remote' } });
  assert.equal(saved.settings.management?.embedding.model, 'test-embedding');
  assert.equal(f.config().openViking?.management?.embeddingApiKey, '');
  assert.ok(f.upstream.file.includes(embeddingSecret));
  f.upstream.file = f.upstream.file.replace('test-embedding', 'other');
  f.upstream.revision++;
  const latest = await f.readSettings();
  assert.equal(latest.settings.management?.embedding.model, 'other');
  f.upstream.writable = false;
  const readOnly = await f.readSettings();
  assert.deepEqual(
    await f.json(
      {
        operation: 'saveOpenViking',
        settings: readOnly.settings,
        expectedRevision: readOnly.revision,
      },
      403,
    ),
    { error: 'OV_CONFIG_ACCESS_DENIED' },
  );
});

test(
  'removal cannot follow a changed connection to another service with the same URI',
  { timeout: 30000 },
  async (t) => {
    const first = await fixture(t);
    const second = await fixture(t);
    await first.save();
    await first.start();
    await first.waitFor('succeeded');
    const { remote } = await first.status();
    assert.ok(remote.exists);
    second.upstream.current.set(remote.uri, Buffer.from('other service'));
    await first.save(second.settings);
    const command = {
      operation: 'removeOpenViking',
      ...selection,
      expectedUri: remote.uri,
      expectedRevision: remote.revision,
    };
    assert.deepEqual(await first.json(command, 409), { error: 'OV_TARGET_CHANGED' });
    assert.equal(second.upstream.requests.length, 0);
    assert.deepEqual(second.upstream.current.get(remote.uri), Buffer.from('other service'));
    assert.deepEqual(first.upstream.current.get(remote.uri), Buffer.from(originalText));
    await first.save(first.settings);
    assert.deepEqual(await first.json(command, 409), { error: 'OV_TARGET_CHANGED' });
    assert.ok(first.upstream.current.has(remote.uri));
  },
);

test(
  'probes and saves reject cross-service key reuse before contacting another destination',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const other = await fixture(t);
    f.upstream.auth = 'apiKey';
    const saved = await f.save({ ...f.settings, authMode: 'apiKey', apiKey: secret });
    for (const settings of [
      { ...saved.settings, baseUrl: other.settings.baseUrl },
      { ...saved.settings, baseUrl: f.settings.baseUrl + '/other' },
      { ...saved.settings, account: 'different' },
      { ...saved.settings, user: 'different' },
    ]) {
      for (const command of [
        { operation: 'testOpenViking', settings },
        { operation: 'saveOpenViking', settings, expectedRevision: saved.revision },
      ])
        assert.deepEqual(await f.json(command, 400), { error: 'OV_CONFIG_INVALID' });
    }
    assert.equal(other.upstream.requests.length, 0);
    assert.equal(f.upstream.requests.length, 0);
    assert.deepEqual(await f.readSettings(), saved);
    other.upstream.auth = 'apiKey';
    const check = parseOpenVikingCheck(
      await f.json({
        operation: 'testOpenViking',
        settings: { ...saved.settings, baseUrl: other.settings.baseUrl, apiKey: secret },
      }),
    );
    assert.equal(check.ready, true);
  },
);

test(
  'restart preserves an external edit even across repeated retries of interrupted indexing',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    await f.save();
    f.upstream.task = 'running';
    await f.start();
    await f.waitForTask();
    const active = await f.waitFor('running', 'indexing');
    await f.restart();
    await f.waitFor('interrupted');
    const edit = Buffer.from('newer remote version');
    f.upstream.current.set(active.indexedUri, edit);
    f.upstream.task = 'completed';
    for (const attempt of [2, 3]) {
      assert.equal((await f.start()).record?.attempt, attempt);
      assert.equal((await f.waitFor('failed')).error, 'OV_CONFLICT');
      assert.equal(f.upstream.batches.length, 1);
      assert.deepEqual(f.upstream.current.get(active.indexedUri), edit);
    }
  },
);

test(
  'external deletion invalidates visible success and reimport restores only an absent target',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    await f.save();
    await f.start();
    const prior = await f.waitFor('succeeded');
    f.upstream.current.delete(prior.indexedUri);
    const absent = await f.status();
    assert.equal(absent.remote.exists, false);
    assert.equal(absent.record, null);
    assert.equal((await f.start()).skipped, false);
    const restored = await f.waitFor('succeeded');
    assert.equal(restored.attempt, 2);
    assert.deepEqual(f.upstream.current.get(prior.indexedUri), Buffer.from(originalText));
    f.upstream.current.set(prior.indexedUri, Buffer.from('other content'));
    assert.equal((await f.status()).record, null);
    assert.deepEqual(
      await f.json(
        { operation: 'importOpenViking', ...selection, expectedText: originalText },
        409,
      ),
      { error: 'OV_CONFLICT' },
    );
    assert.equal(f.upstream.current.get(prior.indexedUri)?.toString(), 'other content');
    f.upstream.current.delete(prior.indexedUri);
    f.upstream.changeBeforePublish = true;
    assert.equal((await f.start()).skipped, false);
    assert.equal((await f.waitFor('failed')).error, 'OV_CONFLICT');
    assert.equal(f.upstream.current.get(prior.indexedUri)?.toString(), 'external edit');
    assert.equal(f.upstream.batches.length, 2);
  },
);

for (const indexed of [true, false]) {
  test(`OpenViking removes remote files even when indexed=${indexed}, keeps local edits and permits reimport`, async (t) => {
    const f = await fixture(t);
    await f.save();
    await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
    f.upstream.task = indexed ? 'completed' : 'failed';
    await f.start();
    const receipt = await f.waitFor(indexed ? 'succeeded' : 'failed');
    const ready = await f.status();
    assert.deepEqual(ready.remote, {
      uri: receipt.indexedUri,
      exists: true,
      revision: (await f.readSettings()).revision,
    });
    const remove = (uri = receipt.indexedUri, code = 200) =>
      f.json(
        {
          operation: 'removeOpenViking',
          ...selection,
          expectedUri: uri,
          expectedRevision: ready.remote.revision,
        },
        code,
      );
    const unrelated = 'viking://resources/dev-doc/current/projects/other/keep.md';
    f.upstream.current.set(unrelated, Buffer.from('keep'));
    const rejected = object(await remove(unrelated, 409));
    assert.equal(rejected.error, 'OV_TARGET_CHANGED');
    assert.ok(f.upstream.current.has(unrelated));
    f.upstream.remoteDirectory = true;
    assert.equal(object(await remove(receipt.indexedUri, 409)).error, 'OV_REMOTE_NOT_FILE');
    f.upstream.remoteDirectory = false;
    f.upstream.failRemove = true;
    assert.equal(object(await remove(receipt.indexedUri, 502)).error, 'OV_UPSTREAM');
    assert.equal((await f.status()).remote?.exists, true);
    f.upstream.failRemove = false;
    f.upstream.keepRemoved = true;
    assert.equal(object(await remove(receipt.indexedUri, 409)).error, 'OV_REMOVE_FAILED');
    f.upstream.keepRemoved = false;
    const edited = originalText + 'local change';
    await writeFile(f.file, edited);
    const changed = await f.status();
    assert.equal(changed.record, null);
    assert.equal(changed.remote?.exists, true, 'Remote presence is independent of the local hash');
    const removed = parseImportStatus(await remove());
    assert.equal(removed.record, null);
    assert.equal(removed.remote?.exists, false);
    assert.equal(await readFile(f.file, 'utf8'), edited);
    assert.ok(f.upstream.current.has(unrelated));
    await remove(); // Already absent is an idempotent success.
    await f.restart();
    assert.equal((await f.status()).record, null);
    await writeFile(f.file, originalText);
    f.upstream.task = 'completed';
    const reimported = await f.start();
    assert.equal(
      reimported.skipped,
      false,
      'Removal invalidates the old successful deduplication receipt',
    );
    await f.waitFor('succeeded');
    assert.deepEqual(f.upstream.current.get(receipt.indexedUri), Buffer.from(originalText));
    const forbidden = object(
      await f.json(
        {
          operation: 'removeOpenViking',
          ...selection,
          expectedUri: receipt.indexedUri,
          expectedRevision: (await f.status()).remote.revision,
          recursive: true,
        },
        400,
      ),
    );
    assert.equal(forbidden.error, 'INVALID_INPUT');
  });
}

test('OpenViking refuses removal while the same remote file is still publishing', async (t) => {
  const f = await fixture(t);
  await f.save();
  await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
  f.upstream.task = 'running';
  const accepted = await f.start();
  await f.waitForTask();
  assert.equal(
    object(
      await f.json(
        {
          operation: 'removeOpenViking',
          ...selection,
          expectedUri: accepted.record?.indexedUri,
          expectedRevision: (await f.status()).remote.revision,
        },
        429,
      ),
    ).error,
    'OV_BUSY',
  );
  assert.ok(f.upstream.current.has(accepted.record!.indexedUri));
  f.upstream.task = 'completed';
  await f.waitFor('succeeded');
});

test('OpenViking serializes removal with import admission and reconciles a disappeared remote file', async (t) => {
  const f = await fixture(t);
  await f.save();
  await f.json({ operation: 'inspect', workspaceId: selection.workspaceId });
  await f.start();
  const receipt = await f.waitFor('succeeded');
  f.upstream.holdRemove = true;
  f.upstream.removeDisappeared = true;
  const expectedRevision = (await f.status()).remote.revision;
  const waiting = f.waitForRemoval();
  const removal = f.json({
    operation: 'removeOpenViking',
    ...selection,
    expectedUri: receipt.indexedUri,
    expectedRevision,
  });
  try {
    await waiting;
    const rejected = object(
      await f.json(
        { operation: 'importOpenViking', ...selection, expectedText: originalText },
        429,
      ),
    );
    assert.equal(rejected.error, 'OV_BUSY');
  } finally {
    f.upstream.releaseRemove();
  }
  assert.equal(parseImportStatus(await removal).remote?.exists, false);
  assert.equal(await readFile(f.file, 'utf8'), originalText);
});

test('model name UTF-8 limits use the same multibyte samples as Rust', async () => {
  const samples = JSON.parse(await readFile('tests/fixtures/model-name-limits.json', 'utf8')) as {
    label: string;
    unit: string;
    count: number;
    accepted: boolean;
  }[];
  for (const sample of samples) {
    const draft = {
      ...defaultManagement,
      embedding: { model: sample.unit.repeat(sample.count), apiBase: '' },
    };
    if (sample.accepted)
      assert.equal(parseManagement(draft).embedding.model, draft.embedding.model, sample.label);
    else assert.throws(() => parseManagement(draft), { code: 'OV_CONFIG_INVALID' });
  }
  assert.equal(
    parseManagement({ ...defaultManagement, embedding: { model: 'known', apiBase: '' } }).embedding
      .dimension,
    undefined,
  );
  for (const dimension of [0, -1, 65537, NaN])
    assert.throws(() =>
      parseManagement({
        ...defaultManagement,
        embedding: { model: 'known', apiBase: '', dimension },
      }),
    );
});

test('model file commit followed by Host failure reports partial persistence and supports reconciliation', async (t) => {
  const f = await fixture(t);
  const first = await f.save({ ...f.settings, management: f.management });
  const path = join(f.profileDir, 'dev-doc/openviking/ov.conf');
  const before = await readFile(path, 'utf8');
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(
    saveConfiguration(
      f.profileDir,
      cancelled.signal,
      mergeOpenViking({
        ...first.settings,
        management: {
          ...f.management,
          embedding: { ...f.management.embedding, model: 'cancelled-model' },
        },
      }),
      undefined,
    ),
  );
  assert.equal(
    await readFile(path, 'utf8'),
    before,
    'Cancellation before commit leaves the model file unchanged',
  );
  f.failConfigWrite(true);
  const settings = {
    ...first.settings,
    management: {
      ...f.management,
      embedding: { ...f.management.embedding, model: 'partial-model' },
    },
  };
  assert.deepEqual(
    await f.json({ operation: 'saveOpenViking', settings, expectedRevision: first.revision }, 409),
    { error: 'OV_CONFIGURATION_PARTIAL' },
  );
  assert.equal(JSON.parse(await readFile(path, 'utf8')).embedding.dense.model, 'partial-model');
  const actual = await f.readSettings();
  assert.equal(actual.settings.management?.embedding.model, 'partial-model');
  assert.notEqual(actual.revision, first.revision);
  assert.deepEqual(
    await f.json({ operation: 'saveOpenViking', settings, expectedRevision: first.revision }, 409),
    { error: 'SETTINGS_CONFLICT' },
  );
  f.failConfigWrite(false);
  const saved = await f.save({
    ...actual.settings,
    management: {
      ...settings.management,
      embedding: { ...settings.management.embedding, model: 'retried-model' },
    },
  });
  assert.equal(saved.settings.management?.embedding.model, 'retried-model');
});

test('standards reads only one verified publication and reassembles linked chunks', async (t) => {
  const f = await fixture(t);
  await f.save();
  const base = 'viking://resources/development-standards/';
  const state = base + 'sync-state.json';
  const map = base + 'source-map.json';
  const root = base + 'current';
  const path = 'rust/async.md';
  const head = root + '/rust/async/header.md';
  const body = root + '/rust/async/body.md';
  const registry = 'a'.repeat(64);
  const remote = f.upstream.current;
  const command = { operation: 'readStandards' };
  const publish = (uris: string[]) => {
    const data = JSON.stringify({
      files: { [path]: registry },
      registry_sha256: registry,
      verification: { uri_map: { [path]: uris } },
    });
    const revision = createHash('sha256').update(data).digest('hex');
    remote.set(map, Buffer.from(data));
    remote.set(
      state,
      Buffer.from(
        JSON.stringify({
          status: 'ready',
          target_uri: root,
          source_map_uri: map,
          content_sha256: registry,
          registry_sha256: registry,
          files_verified: 1,
          source_map_sha256: revision,
        }),
      ),
    );
    return revision;
  };
  remote.set(state, Buffer.from('{"status":"syncing"}'));
  assert.deepEqual(await f.json(command, 502), { error: 'OV_NOT_READY' });
  const revision = publish([body, head]);
  remote.set(head, Buffer.from('# Async\n\n<a id="rust-001"></a>'));
  assert.deepEqual(await f.json(command, 502), { error: 'OV_SOURCE_UNAVAILABLE' });
  remote.set(body, Buffer.from('## RUST-001 First'));
  assert.deepEqual(parseStandards(await f.json(command)), {
    revision,
    files: [{ path, text: '# Async\n\n<a id="rust-001"></a>\n\n## RUST-001 First' }],
  });
  remote.set(body, Buffer.from('## RUST-001 Latest'));
  assert.match(parseStandards(await f.json(command)).files[0].text, /Latest/);
  f.upstream.afterRead = (uri) => {
    if (uri === body) publish([head, body]);
  };
  assert.deepEqual(await f.json(command, 409), { error: 'OV_CONFLICT' });
  remote.set(map, Buffer.from('{}'));
  assert.deepEqual(await f.json(command, 409), { error: 'OV_CONFLICT' });
  for (const uri of [
    'viking://resources/private.md',
    root + '/rust/async/../secret.md',
    root + '/rust/async/%2e%2e/secret.md',
    head,
  ]) {
    publish([head, uri]);
    const before = f.upstream.requests.length;
    assert.deepEqual(await f.json(command, 502), { error: 'OV_INVALID_RESPONSE' });
    assert.equal(f.upstream.requests.length - before, 2);
  }
});

test('the rule file survives restart, preserves manual edits and replaces explicit export', async (t) => {
  const f = await fixture(t);
  await f.save();
  const base = 'viking://resources/development-standards/';
  const folder = join(f.workspace, 'docs', 'guide');
  const path = 'case-需求文档.md';
  const other = 'second-需求文档.md';
  const file = join(folder, 'case-适用规范.md');
  const declaration = 'standards-project: demo\njava/REQUIRED.md 参照 RUST-002，另见 RUST-002。';
  await writeFile(join(f.workspace, 'AGENTS.md'), declaration);
  await writeFile(join(folder, path), '要求遵循 RUST-001。');
  await writeFile(join(folder, other), '要求遵循 RUST-001。');
  const remote = f.upstream.current;
  function publish(
    first: string,
    second: string,
    partial = false,
    required: string[] = [],
    schema = 2,
  ) {
    const files: Record<string, string> = {};
    const uri_map: Record<string, string> = {};
    const rule_uri_map: Record<string, string[]> = {};
    const registry = 'a'.repeat(64);
    const rules = [first, second].map((body, i) => ({ id: 'RUST-00' + (i + 1), body }));
    for (const [name, body] of [
      ['rust/REQUIRED.md', '# Rust\n## 开发前必读\n- [类型](types.md)：涉及类型时读取'],
      ['projects/demo/REQUIRED.md', 'Do not infer obligations from the text.'],
      ['java/unused.md', 'must not read'],
      [
        'RULES.md',
        rules
          .map(
            (r) => '| [' + r.id + '](rust/types.md#' + r.id.toLowerCase() + ') | example | Rust |',
          )
          .join('\n'),
      ],
      [
        'rust/types.md',
        '# Rules\n' + rules.map((r) => '## ' + r.id + ' Example\n\n' + r.body).join('\n\n'),
      ],
    ]) {
      const uri = base + 'current/' + name;
      files[name] = createHash('sha256').update(body).digest('hex');
      uri_map[name] = uri;
      remote.set(uri, Buffer.from(body));
    }
    for (const r of rules) rule_uri_map[r.id] = [uri_map['rust/types.md']];
    const map = JSON.stringify({
      files,
      registry_sha256: registry,
      verification: {
        uri_map,
        rule_uri_map,
        items: Object.fromEntries(
          rules.map(({ id }) => [id, { uri: base + 'items/rust/' + id + '.md', sha256: registry }]),
        ),
        rules_mapped: partial ? 3 : 2,
      },
      project_index:
        schema === 0
          ? undefined
          : {
              schema,
              projects: {
                demo: {
                  scopes: ['projects/demo', 'rust'],
                  required,
                  readAlso: {},
                  stages: Object.fromEntries(
                    ['design', 'coding', 'review'].map((stage) => [
                      stage,
                      {
                        eligible: rules.map((r) => r.id).filter((id) => !required.includes(id)),
                        scenes: required.includes('RUST-001')
                          ? []
                          : [{ ids: ['RUST-001'], when: stage }],
                      },
                    ]),
                  ),
                },
              },
            },
    });
    remote.set(base + 'source-map.json', Buffer.from(map));
    remote.set(
      base + 'sync-state.json',
      Buffer.from(
        JSON.stringify({
          status: 'ready',
          target_uri: base + 'current',
          source_map_uri: base + 'source-map.json',
          content_sha256: registry,
          registry_sha256: registry,
          files_verified: 5,
          source_map_sha256: createHash('sha256').update(map).digest('hex'),
        }),
      ),
    );
  }
  const command = { operation: 'applicableRules', ...selection, path };
  const run = async (action: string, codes?: string[], target = path) =>
    parseRulePage(await f.json({ ...command, path: target, action, codes }));
  publish('Initial text', 'Second text');
  remote.delete(base + 'current/java/unused.md');
  const reads: string[] = [];
  f.upstream.afterRead = (uri) => {
    reads.push(uri);
  };
  assert.deepEqual((await run('view')).selected, []);
  const stream = await fetch(f.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ ...command, action: 'parse' }),
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /application\/x-ndjson/);
  const lines = (await stream.text()).trim().split('\n');
  const final = object(JSON.parse(lines.at(-1) ?? 'null'));
  assert.equal(final.phase, 'completed');
  const failed = parseRulePage(final.proposal);
  assert.deepEqual(failed.selected, []);
  assert.deepEqual(failed.basis?.entries, ['projects/demo', 'rust']);
  assert.equal(failed.basis?.project, 'demo');
  assert.equal(failed.basis?.origin, 'declared');
  assert.ok(!JSON.stringify(failed).includes('另见'));
  assert.ok(!failed.basis?.rows.some((r) => r.id === 'RUST-002'));
  await f.json({ ...command, action: 'declaration' }, 400);
  await writeFile(join(f.workspace, 'AGENTS.md'), declaration + '\n# unrelated edit');
  assert.equal((await run('view')).basis?.revision, failed.basis?.revision);
  assert.deepEqual(failed.review?.model, []);
  assert.deepEqual((await run('read')).selected, []);
  assert.deepEqual((await run('read', undefined, other)).selected, []);
  assert.ok(failed.review);
  assert.equal(reads.filter((uri) => uri.endsWith('/rust/types.md')).length, 1);
  assert.equal(reads.filter((uri) => uri.endsWith('/source-map.json')).length, 1);
  const { revision, libraryRevision } = failed.review;
  const { service } = processService();
  const database = join(f.profileDir, 'search.sqlite3');
  let native = await startWorker(service, packageRoot, database);
  try {
    const signal = AbortSignal.timeout(30000);
    const queryStandards = (command: Record<string, unknown>) =>
      native.openViking(
        { ...command, connection: { ...defaultOpenViking, baseUrl: f.settings.baseUrl } },
        signal,
      );
    assert.deepEqual(
      await queryStandards({
        operation: 'findStandards',
        stage: 'coding',
        entries: ['projects/demo', 'rust'],
        query: '输入校验',
      }),
      {
        revision: libraryRevision,
        hits: [{ id: 'RUST-001', uri: base + 'items/rust/RUST-001.md' }],
      },
    );
    for (const stage of ['design', 'coding', 'review']) {
      const reply = object(
        await queryStandards({
          operation: 'standardTopics',
          stage,
          projects: ['demo'],
          resolve: true,
          paths: [],
          codes: [],
        }),
      );
      assert.deepEqual(object(reply.project).scenes, [{ ids: ['RUST-001'], when: stage }]);
    }
    const { context } = matchFixture();
    const reject = JSON.stringify({
      applicable: [],
      pending: [],
      rejected: { unmet: ['RUST-001'] },
    });
    const matches = [
      JSON.stringify({
        applicable: [{ id: 'RUST-001', refs: ['REQ:L1'], reason: '明确要求' }],
        pending: [],
        rejected: {},
      }),
      reject,
      'broken',
      'broken',
      reject,
    ];
    let skipRead = false;
    let corruptDisplay = false;
    let matchScene = true;
    const resolve = (
      request:
        | { action: 'auto' | 'parse' | 'view' }
        | { action: 'keep' | 'adopt'; token: string } = {
        action: 'parse',
      },
    ) =>
      applicableRules(
        {
          ...context,
          signal,
          workspace: {
            ...context.workspace,
            path: f.workspace,
            id: brandString<WorkspaceId>(selection.workspaceId),
          },
          queryStandards,
          request: async (body, caller) => {
            const reply = await native.request(body, caller);
            if (corruptDisplay && object(reply).kind === 'ruleDisplay')
              return { kind: 'ruleDisplay', display: { invalid: true } };
            return reply;
          },
          check() {},
          supervisor: {
            async runOnce(_w, call) {
              assert.doesNotMatch(call.prompt, /要求遵循|Initial text|Second text/);
              assert.match(
                call.prompt,
                /viking:\/\/resources\/development-standards\/source-map.json/,
              );
              const [doc] = call.readers ?? [];
              assert.equal(call.readers?.length, 1);
              if (skipRead)
                return { cleanup: 'confirmed', outcome: { kind: 'completed', candidate: '[]' } };
              const refs = ['docs/guide/' + path, base + 'source-map.json'];
              const content = await doc.read(refs, signal);
              assert.match(content, /要求遵循/);
              assert.equal(await doc.read([refs[0]], signal), 'Already read');
              if (call.label.includes('发现')) {
                call.onUsage?.(90);
                return {
                  cleanup: 'confirmed',
                  outcome: {
                    kind: 'completed',
                    candidate: JSON.stringify({
                      facts: [['REQ:L1']],
                      matches: matchScene ? [{ scene: 'S1', refs: ['REQ:L1'] }] : [],
                      queries: ['输入校验'],
                    }),
                  },
                };
              }
              assert.ok(content.includes(base + 'current/rust/types.md'));
              assert.match(content, /RUST-001/);
              call.onUsage?.(20);
              const candidate = matches.shift();
              assert.ok(candidate !== undefined);
              const submit = call.tools.find(
                (t) => typeof t !== 'string' && t.name === 'devdoc_submit',
              );
              assert.ok(submit && typeof submit !== 'string');
              const receipt = await submit.execute(
                candidate === 'broken' ? {} : JSON.parse(candidate),
                signal,
              );
              return { cleanup: 'confirmed', outcome: { kind: 'completed', candidate: receipt } };
            },
          },
        },
        {
          operation: 'applicableRules',
          workspaceId: selection.workspaceId,
          directory: 'guide',
          expectedProjectPath: 'docs',
          path,
          ...request,
        },
      );
    const confirmed = await resolve();
    matchScene = false;
    assert.deepEqual(confirmed.selected, ['RUST-001']);
    const stats = confirmed.basis?.stats;
    assert.equal(confirmed.warning, null);
    assert.equal(stats?.calls, 2);
    assert.equal(stats?.tokens, 110);
    assert.equal(stats?.duplicates, 2);
    assert.equal(stats?.searches, 1);
    const original = await readFile(file);
    assert.doesNotMatch(original.toString('utf8'), /明确要求|要求遵循|Initial text|discoveryMs/);
    assert.equal(confirmed.evidence[0]?.reason, '明确要求');
    await native.close();
    native = await startWorker(service, packageRoot, database);
    const reopened = await resolve({ action: 'view' });
    assert.deepEqual(reopened.evidence, confirmed.evidence);
    assert.deepEqual(reopened.basis, confirmed.basis);
    assert.equal(reopened.basis?.rows[0].when, 'coding');
    assert.ok(reopened.basis?.rows[0].sources.includes('scene'));
    assert.ok(reopened.basis?.rows[0].sources.includes('read'));
    assert.ok(reopened.basis?.rows[0].sources.includes('semantic'));
    corruptDisplay = true;
    const degraded = parseRulePage(await resolve({ action: 'view' }));
    assert.equal(degraded.displayUnavailable, true);
    assert.deepEqual(degraded.selected, confirmed.selected);
    assert.deepEqual(degraded.evidence, []);
    corruptDisplay = false;
    const ordinary = await native.request(
      {
        operation: 'applicableRules',
        id: selection.workspaceId,
        workspace: f.workspace,
        directory: 'guide',
        path,
        expectedProjectPath: 'docs',
        change: { action: 'read' },
      },
      signal,
    );
    assert.doesNotMatch(JSON.stringify(ordinary), /明确要求|discoveryMs|display|evidence/);
    assert.deepEqual((await run('view')).evidence, []);
    await writeFile(join(folder, path), '新版要求遵循 RUST-001。');
    assert.deepEqual((await resolve({ action: 'view' })).evidence, []);
    await writeFile(join(folder, path), '要求遵循 RUST-001。');
    publish('Changed text', 'Second text');
    assert.deepEqual((await resolve({ action: 'view' })).evidence, []);
    publish('Initial text', 'Second text');
    assert.deepEqual((await resolve({ action: 'view' })).evidence, confirmed.evidence);
    const unmatch = {
      ...command,
      action: 'unmatch',
      codes: ['RUST-001'],
      revision: confirmed.basis?.revision,
      libraryRevision: confirmed.snapshot?.revision,
    };
    await f.json({ ...unmatch, revision: '0'.repeat(64) }, 409);
    // The document explicitly names the first code, so only the additional automatic match is removable.
    await f.json(unmatch, 409);
    await writeFile(
      file,
      original.toString('utf8').replace('- RUST-001', '- RUST-001\n- RUST-002'),
    );
    const extra = await run('view');
    assert.deepEqual(extra.selected, ['RUST-001', 'RUST-002']);
    const cleared = parseRulePage(
      await f.json({ ...unmatch, codes: ['RUST-002'], revision: extra.basis?.revision }),
    );
    assert.deepEqual(cleared.selected, ['RUST-001']);
    assert.doesNotMatch(await readFile(file, 'utf8'), /RUST-002/);
    await writeFile(file, original);
    const reuse = await resolve({ action: 'auto' });
    assert.equal(reuse.reused, true);
    assert.deepEqual(reuse.evidence, []);
    assert.equal(reuse.basis?.run, false);
    const changed = await resolve();
    assert.deepEqual(changed.selected, ['RUST-001']);
    assert.deepEqual(changed.difference?.remove, ['RUST-001']);
    assert.ok(changed.difference);
    const token = changed.difference.token;
    const remaining = matches.length;
    const waiting = await resolve({ action: 'auto' });
    assert.equal(waiting.reused, undefined);
    assert.deepEqual(waiting.difference, changed.difference);
    assert.deepEqual((await resolve({ action: 'view' })).difference, changed.difference);
    assert.deepEqual((await resolve({ action: 'view' })).basis, changed.basis);
    assert.equal(matches.length, remaining);
    // Exercise a mixed proposal through the browser command boundary and the actual rule file.
    const pendingFile = await readFile(file, 'utf8');
    const expiredFile = pendingFile.replace(
      /"library":"[a-f0-9]{64}"/,
      '"library":"' + '0'.repeat(64) + '"',
    );
    await writeFile(file, expiredFile);
    for (const action of ['view', 'auto'] as const) {
      const expired = await resolve({ action });
      assert.equal(expired.warning, 'expired');
      assert.equal(expired.difference, undefined);
      assert.deepEqual(expired.selected, changed.selected);
    }
    await assert.rejects(resolve({ action: 'keep', token }));
    assert.equal(await readFile(file, 'utf8'), expiredFile);
    const mixedFile = pendingFile.replace('## 待确认新增\n', '## 待确认新增\n- RUST-002\n');
    await writeFile(file, mixedFile);
    const decision = { ...command, action: 'adopt', token, accepted: ['RUST-002'] };
    assert.deepEqual((await run('view')).difference, {
      token,
      add: ['RUST-002'],
      remove: ['RUST-001'],
    });
    await f.json({ ...decision, accepted: ['RUST-003'] }, 409);
    await f.json({ ...decision, accepted: ['RUST-002', 'RUST-002'] }, 400);
    await f.json({ ...decision, accepted: [] }, 400);
    await f.json({ ...decision, action: 'keep' }, 400);
    assert.equal(await readFile(file, 'utf8'), mixedFile);
    const mixed = parseRulePage(await f.json(decision));
    assert.deepEqual(mixed.selected, ['RUST-001', 'RUST-002']);
    assert.equal(mixed.difference, undefined);
    assert.deepEqual((await run('view')).selected, mixed.selected);
    await f.json(decision, 409);
    await writeFile(file, mixedFile);
    const removal = parseRulePage(await f.json({ ...decision, accepted: ['RUST-001'] }));
    assert.deepEqual(removal.selected, []);
    assert.equal(removal.difference, undefined);
    assert.deepEqual((await run('view')).selected, []);
    await writeFile(file, pendingFile);
    assert.deepEqual((await resolve({ action: 'keep', token })).selected, ['RUST-001']);
    assert.deepEqual((await resolve({ action: 'view' })).evidence, confirmed.evidence);
    await assert.rejects(resolve({ action: 'adopt', token }));
    skipRead = true;
    const missing = await resolve();
    assert.deepEqual(missing.selected, ['RUST-001']);
    assert.equal(missing.warning, 'fallback');
    assert.match(JSON.stringify(missing.diagnostics), /NOT_READ/);
    skipRead = false;
    const incomplete = await resolve();
    assert.equal(incomplete.warning, 'fallback');
    assert.deepEqual(incomplete.selected, ['RUST-001']);
    assert.deepEqual((await resolve({ action: 'view' })).evidence, confirmed.evidence);
    publish('First', 'Second', false, ['RUST-002']);

    const partial = await resolve();
    assert.equal(partial.warning, 'fallback');
    assert.deepEqual(partial.selected, ['RUST-001']);
    assert.equal(partial.basis?.rows.find((row) => row.id === 'RUST-002')?.decision, 'required');
    assert.deepEqual(partial.required, []);
    publish('Initial text', 'Second text');
    const replacement = await resolve();
    assert.ok(replacement.difference);
    assert.deepEqual(
      (await resolve({ action: 'adopt', token: replacement.difference.token })).selected,
      [],
    );
    publish('First', 'Second', false, ['RUST-001', 'RUST-002']);
    const onlyRequired = await resolve();
    const reopenedRequired = parseRulePage(await resolve({ action: 'view' }));
    assert.deepEqual(reopenedRequired.basis, onlyRequired.basis);
    assert.deepEqual(reopenedRequired.required, onlyRequired.selected);
    assert.throws(() => parseRulePage({ ...onlyRequired, required: ['UNLINKED-001'] }));
    assert.throws(() => parseRulePage({ ...onlyRequired, required: ['RUST-001', 'RUST-001'] }));
    assert.deepEqual(onlyRequired.selected, ['RUST-001', 'RUST-002']);
    assert.deepEqual(onlyRequired.evidence, []);
    await f.json(
      {
        ...unmatch,
        revision: onlyRequired.basis?.revision,
        libraryRevision: onlyRequired.snapshot?.revision,
      },
      409,
    );
    assert.ok(onlyRequired.basis?.rows.every((row) => row.decision === 'required'));
    publish('状态：retired。', 'Second', false, ['RUST-001']);
    const inactive = await resolve();
    assert.equal(inactive.basis?.problem, 'inactive');
    assert.deepEqual(inactive.selected, onlyRequired.selected);
    publish('Initial text', 'Second text');
  } finally {
    await native.close();
  }
  // The second Worker had a different SQLite database but published to this same file.
  assert.deepEqual((await run('view')).selected, ['RUST-001', 'RUST-002']);
  await rm(file);
  assert.deepEqual((await run('view')).selected, []);
  const confirm = { ...command, action: 'confirm', codes: ['RUST-001'], revision, libraryRevision };
  await f.json({ ...confirm, revision: '0'.repeat(64) }, 409);
  await f.json({ ...confirm, libraryRevision: '0'.repeat(64) }, 409);
  assert.deepEqual(parseRulePage(await f.json(confirm)).selected, ['RUST-001']);
  assert.deepEqual(parseRulePage(await f.json({ ...confirm, codes: ['RUST-002'] })).selected, [
    'RUST-001',
    'RUST-002',
  ]);
  for (const [declaration, problem] of [
    ['standards-project: unknown', 'unregistered'],
    ['standards-project: ../demo', 'malformed'],
    ['standards-project: demo\nstandards-project: demo', 'duplicate'],
    ['rust/REQUIRED.md RUST-001', 'unknown'],
  ]) {
    await writeFile(join(f.workspace, 'AGENTS.md'), declaration);
    const skipped = await run('parse');
    assert.equal(skipped.warning, 'noScope');
    assert.equal(skipped.basis?.problem, problem);
    assert.deepEqual(skipped.selected, ['RUST-001', 'RUST-002']);
  }
  await runFile('git', ['remote', 'add', 'origin', 'git@example.invalid:private/demo.git'], {
    cwd: f.workspace,
  });
  const byRemote = await run('view');
  assert.equal(byRemote.basis?.origin, 'git');
  assert.equal(byRemote.basis.project, 'demo');
  assert.ok(!JSON.stringify(byRemote).includes('example.invalid'));
  await writeFile(join(f.workspace, 'AGENTS.md'), 'standards-project: other');
  assert.equal((await run('view')).basis?.problem, 'unregistered');
  await writeFile(join(f.workspace, 'AGENTS.md'), declaration);
  for (const schema of [0, 1]) {
    publish('Initial text', 'Second text', false, [], schema);
    const blocked = await run('parse');
    assert.equal(blocked.basis?.problem, schema === 0 ? 'missing' : 'unsupported');
    assert.deepEqual(blocked.selected, ['RUST-001', 'RUST-002']);
  }
  publish('Initial text', 'Second text');
  await run('remove', ['RUST-001']);
  await f.json(confirm, 409);
  assert.deepEqual((await run('parse')).review?.model ?? [], []);
  await f.restart();
  assert.deepEqual((await run('parse')).selected, ['RUST-002']);
  await run('add', ['RUST-001']);
  const readsBefore = reads.length;
  const summary = parseOverview(
    await f.json({ operation: 'deliveryOverview', workspaceId: selection.workspaceId, after: 0 }),
    0,
  );
  assert.equal(summary.project, 'docs');
  assert.equal(summary.summary.rows.find((row) => row.path === path)?.stage, 'rules');
  assert.equal(reads.length, readsBefore);
  assert.deepEqual((await run('parse')).selected, ['RUST-001', 'RUST-002']);
  const savedFile = await readFile(file, 'utf8');
  assert.match(savedFile, /^# 适用规范/);
  assert.match(savedFile, /## 人工补充\n- RUST-001/);
  assert.match(savedFile, /- RUST-002/);
  assert.doesNotMatch(savedFile, /Initial text|Second text/);
  await f.json({ ...command, action: 'export' }, 400);
  publish('状态：superseded。', 'Latest text');
  const current = await run('read');
  assert.match(
    current.snapshot?.files.find((v) => v.path === 'rust/types.md')?.text ?? '',
    /Latest text/,
  );
  assert.deepEqual(current.snapshot?.catalog?.invalid, ['RUST-001']);
  publish('missing body', 'new revision');
  remote.delete(base + 'current/rust/types.md');
  const unavailable = await run('read');
  assert.equal(unavailable.warning, 'unavailable');
  assert.ok(unavailable.diagnostics && 'libraryError' in unavailable.diagnostics);
  assert.deepEqual(unavailable.selected, ['RUST-001', 'RUST-002']);
  publish('Recovered', 'Second text');
  assert.deepEqual((await run('clean', ['RUST-001'])).selected, ['RUST-001', 'RUST-002']);
  publish('Updated', '状态：unknown', true);
  assert.deepEqual((await run('clean', ['RUST-002'])).selected, ['RUST-001', 'RUST-002']);
  publish('状态：retired。', 'Second text');
  assert.deepEqual((await run('clean', ['RUST-001', 'RUST-002'])).selected, ['RUST-002']);
  assert.deepEqual((await run('read', undefined, other)).selected, []);
  assert.doesNotMatch(await readFile(file, 'utf8'), /RUST-001/);
  assert.match(await readFile(file, 'utf8'), /- RUST-002/);
  await f.json({ ...command, action: 'add', codes: ['RUST-001'], body: 'fake' }, 400);
  await f.json({ ...command, action: 'add', codes: ['RUST-001'] }, 409);
  await f.json({ ...command, action: 'read', path: '../case-需求文档.md' }, 400);
  publish('Active again', 'Current');
  f.upstream.afterRead = (uri) => {
    if (uri.endsWith('rust/types.md')) writeFileSync(join(folder, 'case-技术方案.md'), '新增方案');
  };
  await f.json({ ...command, action: 'parse' }, 409);
  f.upstream.afterRead = () => {};
  assert.deepEqual((await run('read')).selected, ['RUST-002']);
  await writeFile(file, 'Unrelated notes');
  await f.json({ ...command, action: 'parse' }, 409);
  assert.equal(await readFile(file, 'utf8'), 'Unrelated notes');
});

test('discovery counts distinct fact groups, checks every reference and keeps unmatched facts', () => {
  const lines = new Map([
    ['REQ:L1', 'one'],
    ['DES:L2', 'two'],
  ]);
  const labels = new Map([['S1', { ids: ['RUST-001'], when: 'test' }]]);
  const input = {
    facts: [['REQ:L1'], ['REQ:L1']],
    matches: [{ scene: 'S1', refs: ['DES:L2'] }],
    queries: ['first', 'first', 'second'],
  };
  const read = (data: unknown) => discovery(JSON.stringify(data), lines, labels);
  const valid = read(input);
  assert.equal(valid.factCount, 1);
  assert.deepEqual(valid.facts, [['REQ:L1'], ['DES:L2']]);
  assert.equal(valid.queries.size, 2);
  assert.deepEqual(read({ ...input, matches: [] }).facts, [['REQ:L1']]);
  for (const queries of [[], Array(5).fill('term')])
    assert.throws(() => read({ ...input, queries }), /RESULT_SHAPE/);
  assert.throws(
    () => read({ ...input, matches: [{ scene: 'S1', refs: ['REQ:L2'] }] }),
    /EVIDENCE_ID/,
  );
});

test('rule decisions are exhaustive, disjoint and bound to delivered handles and lines', () => {
  const read = new Set(['RUST-001', 'RUST-002', 'RUST-003']);
  const item = { id: 'RUST-001', refs: ['REQ:L1'], decision: 'applicable', reason: 'input' };
  const other = { ...item, id: 'RUST-002', decision: 'pending' };
  const no = { id: 'RUST-003', decision: 'rejected', category: 'unmet' };
  const lines = new Map([
    ['REQ:L1', 'a'],
    ['DES:L2', 'b'],
  ]);
  const decode = (...decisions: unknown[]) => readMatches({ decisions }, read, lines);
  const good = decode(item, other, no);
  assert.equal(good.hits.get(item.id)?.quote, 'a');
  assert.equal(good.pending.get(other.id)?.reason, 'input');
  assert.equal(good.rejected.get(no.id), 'unmet');
  for (const refs of [[], ['REQ:L1']])
    assert.equal(decode(item, other, { ...no, refs, reason: '背景' }).rejected.get(no.id), 'unmet');
  for (const extra of [{ refs: ['REQ:L404'] }, { reason: 2 }, { unauthorized: true }])
    assert.ok(decode(item, other, { ...no, ...extra }).issues.length);
  for (const bad of [undefined, 'other', 42]) {
    assert.equal(decode(item, other, { ...no, category: bad }).issues[0].code, 'REASON');
  }
  assert.equal(decode(item, no).rejected.size, 0);
  for (const refs of [[], ['REQ:L1', 'REQ:L1'], ['DES:L1'], [1]])
    assert.equal(decode({ ...item, refs }, other, no).issues[0].code, 'EVIDENCE_ID');
  assert.equal(decode(item, other, no, item).issues[0].code, 'DUPLICATE_RULE');
  assert.equal(decode(item, no).issues[0].code, 'UNDECIDED');
  assert.equal(decode(item, no).hits.size, 0);
  assert.equal(readMatches('broken', read, lines).issues[0].code, 'RESULT_SHAPE');
});

function wireSelection({
  entries,
  required,
  scenes,
  eligible,
  readAlso,
  ...selection
}: ReturnType<typeof matchFixture>['input']) {
  return selection;
}

function matchFixture() {
  const input = {
    selected: [],
    added: [],
    excluded: [],
    revision: 'a'.repeat(64),
    documentRevision: 'b'.repeat(64),
    initialized: false,
    fingerprint: null,
    pending: null,
    verification: 'missing' as const,
    entries: ['rust'],
    identity: { source: 'declared' as const, id: 'demo' },
    required: [],
    scenes: [],
    eligible: [],
    readAlso: {},
    requirement: '显示"关联标签"\n修改图书',
    design: '分类校验',
  };
  const context: PromptContext = {
    skills: new PromptSkills(),
    signal: new AbortController().signal,
    executionMs: 10000,
    workspace: {
      id: brandString<WorkspaceId>('demo'),
      title: 'Demo',
      path: 'C:/demo',
      sessionIds: [],
    },
  };
  return { context, input };
}

test('project declarations protect required topics, honor exclusions, and explain scoped references even with no model matches', async () => {
  const { context, input } = matchFixture();
  const root = 'projects/demo-module-books';
  const prefix = 'DEMO-MODULE-BOOKS-DEV-';
  const [one, two, three, four, five] = [1, 2, 3, 4, 5].map((i) => prefix + '00' + i);
  const paths = ['development.md', 'development.md', 'other.md', 'scoped.md', 'scoped.md'];
  const ids = [one, two, three, four, five];
  const registry =
    ids
      .map(
        (id, i) =>
          '| [' + id + '](' + root + '/' + paths[i] + '#' + id.toLowerCase() + ') | Rule | Books |',
      )
      .join('\n') + '\n| [JAVA-001](java/base.md#java-001) | Foreign | Java |';
  const revision = '1'.repeat(64);
  const files = [
    { path: 'RULES.md', text: registry },
    {
      path: root + '/REQUIRED.md',
      text:
        '# 规范入口\n## 开发前读取\n- [项目开发约定](development.md)：完整读取 DEV-001 至 DEV-002 及其适用条件、冲突处理。\n- [条件规则](scoped.md#' +
        four.toLowerCase() +
        ')：涉及借阅时读取。\n## 专项规范\n- [其他](other.md)',
    },
  ];
  const changes: string[][] = [];
  let calls = 0;
  let stopAt = 0;
  const check = (action: 'read' | 'view' | 'parse') =>
    applicableRules(
      {
        ...context,
        check() {},
        async request(command) {
          const change = object(object(command).change);
          if (change.action !== 'read') {
            assert.equal(change.action, 'parse');
            assert.ok(Array.isArray(change.codes));
            changes.push(change.codes);
          }
          return {
            ...wireSelection(input),
            kind: 'applicableRules',
            identity: { source: 'declared', id: 'demo-module-books' },
            requirement: '借阅流程变更 ' + three + ' JAVA-001 UNKNOWN-001',
            design: four,
            excluded: [two],
            selected: changes.at(-1) ?? [],
          };
        },
        async queryStandards(command) {
          if (command.operation === 'standardsRevision') return revision;
          if (command.operation === 'findStandards') return { revision, hits: [] };
          assert.equal(command.operation, 'standardTopics');
          assert.ok(Array.isArray(command.paths));
          const loaded = command.paths.length > 1;
          if (loaded)
            assert.deepEqual([...command.paths].sort(), [
              root + '/development.md',
              root + '/other.md',
              root + '/scoped.md',
            ]);
          const topics = [...new Set(paths)].map((path) => ({
            path: root + '/' + path,
            text: ids
              .filter((_, i) => paths[i] === path)
              .map((id) => '## ' + id + ' Rule\n\nA body')
              .join('\n\n'),
          }));
          return {
            revision,
            project: {
              status: 'ready',
              version: revision,
              id: 'demo-module-books',
              scopes: [root],
              required: [one, two],
              eligible: [three, four, five],
              readAlso: { [one]: [five] },
              scenes: [{ ids: [four], when: '借阅流程发生变化' }],
            },
            locations: Object.fromEntries(
              topics.map((t) => [
                t.path,
                ['viking://resources/development-standards/current/' + t.path],
              ]),
            ),
            files: loaded ? [...files, ...topics] : files,
            catalog: {
              known: [...ids, 'JAVA-001'],
              active: loaded ? ids : [],
              invalid: [],
              deferred: loaded ? ['JAVA-001'] : [...ids, 'JAVA-001'],
              complete: true,
            },
          };
        },
        supervisor: {
          async runOnce(_w, call) {
            calls++;
            if (calls === stopAt)
              return { cleanup: 'confirmed', outcome: { kind: 'failed', code: 'REASONING_LOOP' } };
            assert.doesNotMatch(call.prompt, /借阅流程发生变化/);
            assert.doesNotMatch(call.prompt, /A body|借阅流程变更|JAVA-001/);
            assert.ok(!call.prompt.includes(one));
            const [doc] = call.readers ?? [];
            await doc.read(['docs/guide/需求文档.md', 'docs/guide/技术方案.md'], context.signal);
            const index = await doc.read(
              ['viking://resources/development-standards/source-map.json'],
              context.signal,
            );
            if (calls === 1) {
              assert.equal('outputSchema' in call, false);
              assert.match(index, /借阅流程发生变化/);
              assert.ok(!index.includes(four));
              return {
                cleanup: 'confirmed',
                outcome: {
                  kind: 'completed',
                  candidate: JSON.stringify({
                    facts: [['REQ:L1']],
                    matches: [
                      { scene: 'S1', refs: ['REQ:L1'] },
                      { scene: 'S1', refs: ['DES:L1'] },
                    ],
                    queries: ['输入校验'],
                  }),
                },
              };
            }
            assert.doesNotMatch(index, /借阅流程发生变化|输入校验/);
            assert.ok(index.includes(JSON.stringify({ [four]: ['DES:L1', 'REQ:L1'] })));
            for (const p of new Set(paths))
              assert.ok(
                index.includes(
                  'viking://resources/development-standards/current/' + root + '/' + p,
                ),
              );
            assert.ok(index.includes(five));
            assert.match(index, /A body/);
            const submit = call.tools.find(
              (t) => typeof t !== 'string' && t.name === 'devdoc_submit',
            );
            assert.ok(submit && typeof submit !== 'string');
            const decide = (id: string) =>
              submit.execute(
                { applicable: [], pending: [], rejected: { unmet: [id] } },
                context.signal,
              );
            assert.match(await decide(three), /UNDECIDED/);
            const receipt = await decide(four);
            assert.equal(receipt, 'accepted');
            await assert.rejects(decide(three), /AGENT_SCOPE/);
            return { cleanup: 'confirmed', outcome: { kind: 'completed', candidate: '已提交。' } };
          },
        },
      },
      {
        operation: 'applicableRules',
        workspaceId: 'demo',
        directory: 'guide',
        path: '需求文档.md',
        expectedProjectPath: 'docs',
        action,
      },
    );
  await check('read');
  await check('view');
  assert.equal(calls, 0);
  assert.equal(changes.length, 0);
  const result = await check('parse');
  assert.equal(calls, 2);
  const basis = parseRulePage(result).basis;
  assert.ok(basis?.run);
  assert.deepEqual(changes, [[one]]);
  const rows = new Map(basis.rows.map((r) => [r.id, r]));
  assert.equal(rows.get(one)?.decision, 'required');
  assert.equal(rows.get(two)?.decision, 'excluded');
  assert.deepEqual(rows.get(three)?.sources, ['requirement', 'read']);
  assert.equal(rows.get(three)?.decision, 'negative');
  assert.equal(rows.get(three)?.category, 'unmet');
  assert.equal(basis.stats?.facts, 1);
  assert.equal(basis.stats?.scenes, 1);
  assert.deepEqual(rows.get(four)?.sources, ['design', 'scene', 'read']);
  assert.equal(rows.get(four)?.when, '借阅流程发生变化');
  assert.ok(!rows.has(five));
  assert.equal(rows.get('JAVA-001')?.decision, 'outside');
  assert.equal(rows.get('UNKNOWN-001')?.decision, 'unverified');
  for (stopAt of [1, 2]) {
    calls = 0;
    const stopped = parseRulePage(await check('parse'));
    assert.equal(calls, stopAt);
    assert.equal(stopped.warning, 'fallback');
    assert.deepEqual(stopped.selected, [one]);
    assert.deepEqual(changes, [[one]]);
    assert.ok(stopped.diagnostics && 'issues' in stopped.diagnostics);
    assert.deepEqual(
      stopped.diagnostics.issues.map((issue) => issue.code),
      ['REASONING_LOOP'],
    );
  }
  for (const extra of [
    { decision: 'made-up' },
    { decision: 'confirmed', category: 'unmet' },
    { decision: 'negative', category: 'made-up' },
    { sources: ['agents', 'agents'] },
    { raw: 'private' },
  ]) {
    assert.throws(() =>
      parseRulePage({ ...result, basis: { ...basis, rows: [{ ...basis.rows[0], ...extra }] } }),
    );
  }
});

test('evidence ranges require exact endpoints and preserve group boundaries', () => {
  const lines = new Map<string, string>();
  numberDocument('first\n\nthird\n' + 'x'.repeat(201), 'REQ', lines);
  numberDocument('design', 'DES', lines);
  const read = (refs: string[]) =>
    discovery(
      JSON.stringify({ facts: [refs, ['DES:L1']], matches: [], queries: ['one'] }),
      lines,
      new Map(),
    );
  for (const text of ['explanation', '{', '{}', '{"facts":[]}', 'null'])
    assert.throws(() => discovery(text, lines, new Map()));
  assert.deepEqual(read(['REQ:L1-L3']).facts, [['REQ:L1', 'REQ:L3'], ['DES:L1']]);
  assert.equal(read(['REQ:L4#2']).facts[0][0], 'REQ:L4#2');
  for (const refs of [
    ['REQ:L1-L2'],
    ['REQ:L1-DES:L1'],
    ['REQ:L3-L1'],
    ['REQ:L3-L4'],
    ['REQ:L1-L3', 'REQ:L3'],
    ['REQ:L1-L99999999'],
  ])
    assert.throws(() => read(refs), /EVIDENCE_ID/);
});

test('grouped decisions seal valid rows and permit only one targeted correction', async () => {
  const signal = new AbortController().signal;
  const id = 'RUST-001';
  const other = 'RUST-002';
  const a = { id, refs: ['REQ:L1'], reason: 'target' };
  const part = { applicable: [a], pending: [], rejected: {} };
  const supply = { ...part, applicable: [], rejected: { unmet: [other] } };
  const setup = (ready = true) =>
    judgmentTool(new Set([id, other]), new Map([['REQ:L1', 'a']]), () => ready);
  await assert.rejects(setup(false).tool.execute(part, signal), /AGENT_SCOPE/);
  const extra = 'RUST-003';
  const run = setup();
  const issue = await run.tool.execute({ ...part, rejected: { absent: [extra] } }, signal);
  assert.ok(issue.includes('"remove":["RUST-003"]'));
  assert.equal(run.result()?.hits.size, 0);
  assert.equal(await run.tool.execute({ ...supply, remove: [extra] }, signal), 'accepted');
  assert.equal(run.result()?.hits.get(id)?.quote, 'a');
  assert.equal(run.result()?.rejected.get(other), 'unmet');
  await assert.rejects(run.tool.execute(supply, signal), /AGENT_SCOPE/);
  for (const correction of [
    part,
    { ...supply, applicable: [{ ...a, reason: 'changed' }] },
    { ...supply, pending: [a] },
  ]) {
    const bad = setup();
    assert.match(await bad.tool.execute(part, signal), /UNDECIDED/);
    assert.equal(await bad.tool.execute(correction, signal), 'rejected');
    assert.equal(bad.result()?.hits.size, 0);
    await assert.rejects(bad.tool.execute(supply, signal), /AGENT_SCOPE/);
  }
  const noReceipt = setup();
  await noReceipt.tool.execute({ ...part, rejected: { absent: [extra] } }, signal);
  assert.equal(await noReceipt.tool.execute(supply, signal), 'rejected');
  assert.deepEqual(
    noReceipt.result()?.issues.map((i) => i.code),
    ['RULE_ID', 'UNDECIDED'],
  );
  const malformed = setup();
  await malformed.tool.execute(part, signal);
  assert.equal(await malformed.tool.execute({ rejected: { unmet: [other] } }, signal), 'rejected');
  assert.deepEqual(malformed.result()?.issues, [
    { code: 'RESULT_SHAPE' },
    { code: 'UNDECIDED', rule: other },
  ]);
  const resend = setup();
  await resend.tool.execute(part, signal);
  assert.equal(
    await resend.tool.execute({ ...part, rejected: supply.rejected }, signal),
    'accepted',
  );
  const unsafe = setup();
  assert.equal(await unsafe.tool.execute({ decisions: [] }, signal), 'rejected');
  assert.equal(unsafe.result()?.issues[0].code, 'RESULT_SHAPE');
});

test('semantic recall validates the tail and caps only distinct hits per term', async () => {
  const { context, input } = matchFixture();
  const ids = Array.from({ length: 15 }, (_, i) => 'RUST-' + String(i + 1).padStart(3, '0'));
  const revision = input.revision;
  const root = 'viking://resources/development-standards/';
  const path = 'rust/book.md';
  const state = {
    ...input,
    requirement: ids[14],
    design: '',
    eligible: ids,
    scenes: [{ ids: [ids[13]], when: 'change' }],
  };
  const snapshot = {
    revision,
    locations: { [path]: [root + 'current/' + path] },
    files: [
      {
        path: 'RULES.md',
        text: ids
          .map((id) => '| [' + id + '](' + path + '#' + id.toLowerCase() + ') | Rule | Rust |')
          .join('\n'),
      },
      { path, text: ids.map((id) => '## ' + id + ' Rule\n\nRead this.').join('\n\n') },
    ],
    catalog: { known: ids, active: ids, invalid: [], complete: true },
  };
  const execute = (badTail: boolean) =>
    resolveRules(
      {
        ...context,
        async queryStandards(command) {
          const order = command.query === 'first' ? [ids[0], ...ids] : ids.slice(1);
          return {
            revision,
            hits: order.map((id, i) => ({
              id,
              uri: badTail && i === 12 ? 'outside' : root + 'items/rust/' + id + '.md',
            })),
          };
        },
        supervisor: {
          async runOnce(_workspace, call) {
            const [doc] = call.readers ?? [];
            await doc.read(['需求文档.md', root + 'source-map.json'], context.signal);
            const submit = call.tools.find(
              (t) => typeof t !== 'string' && t.name === 'devdoc_submit',
            );
            const candidate =
              submit && typeof submit !== 'string'
                ? await submit.execute(
                    {
                      applicable: [],
                      pending: [],
                      rejected: { unmet: [...ids.slice(0, 11), ids[13], ids[14]] },
                    },
                    context.signal,
                  )
                : JSON.stringify({
                    facts: [['REQ:L1']],
                    matches: [{ scene: 'S1', refs: ['REQ:L1'] }],
                    queries: ['first', 'second'],
                  });
            return { cleanup: 'confirmed', outcome: { kind: 'completed', candidate } };
          },
        },
      },
      state,
      snapshot,
      Date.now() + 10000,
      '需求文档.md',
      async () => snapshot,
    );
  const ok = await execute(false);
  assert.equal(ok.result.warning, null);
  assert.equal(ok.stats.topics, 11);
  assert.equal(ok.stats.activity, 'submitted');
  assert.equal(ok.result.rejected.size, 13);
  assert.equal(ok.plan.ids.has(ids[11]), false);
  assert.deepEqual([...(ok.plan.ids.get(ids[13]) ?? [])], ['scene', 'read']);
  assert.deepEqual([...(ok.plan.ids.get(ids[14]) ?? [])], ['requirement', 'read']);
  const bad = await execute(true);
  assert.equal(bad.result.warning, 'fallback');
  assert.equal(bad.stats.activity, 'search');
  assert.equal(bad.result.diagnostics?.issues[0].code, 'SEARCH_FAILED');
  assert.equal(bad.result.rejected.size, 0);
});
