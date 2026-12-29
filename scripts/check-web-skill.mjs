/** Opt-in local E2E. Uses the installed web plugin, real Codex and throwaway credentials. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile, copyFile, readFile, access } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const cli = resolve('../deepseek-harness/apps/cli/lib/bin.js');
const yaml = createRequire(cli)('js-yaml');
// The dump contains private profile fields. Never include CLI output in thrown errors.
const dump = spawnSync(process.execPath, [cli, '--profile', 'web', '--dump-config'], {
  encoding: 'utf8',
  maxBuffer: 1 << 23,
  stdio: ['ignore', 'pipe', 'pipe'],
});
if (dump.status !== 0) throw Error('Could not load the web profile');
const web = dump.stdout
  .split(/(?=^- id: )/m)
  .filter((s) =>
    /^  name: ['"]?@(local\/dev-doc|deepseek-ai\/dsh-(subagent-codex|session-title))['"]?\s*$/m.test(
      s,
    ),
  )
  .flatMap((s) => {
    try {
      return yaml.load(s);
    } catch {
      throw new Error('Cannot parse DSH test entries');
    }
  });
const plugin = web.find((e) => e.name === '@local/dev-doc');
const stock = web.find((e) => e.name === '@deepseek-ai/dsh-subagent-codex');
const title = web.find((e) => e.name === '@deepseek-ai/dsh-session-title');
assert.ok(
  web.length === 3 &&
    title &&
    !title.disabled &&
    plugin &&
    !plugin.disabled &&
    stock &&
    !stock.disabled,
);
const profile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles/web');
const installed = join(profile, 'node_modules/@local/dev-doc');
const host = await import(
  pathToFileURL(join(process.argv.includes('--source') ? process.cwd() : installed, 'lib/host.js'))
    .href
);
const packages = resolve('../deepseek-harness/packages');
const fromDSH = createRequire(join(packages, 'subagent/subagent/package.json'));
const load = (p) => import(pathToFileURL(join(packages, p, 'lib/index.js')).href);
const { Context } = await import(pathToFileURL(fromDSH.resolve('@deepseek-ai/cordis')).href);
const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load(
  'test-support/agent-loop-testkit',
);
const provider = 'codex';
let primary;
const temporary = new Set();
const ctx = new Context(),
  vault = new Context();
const root = await mkdtemp(join(tmpdir(), 'devdoc-web-'));
const workspace = join(root, 'workspace'),
  skills = join(root, 'skills'),
  name = 'trace-diagnose';
const workspaceId = 'web-probe',
  id =
    'dev-doc-' +
    createHash('sha256')
      .update(JSON.stringify(['owner', workspaceId, workspace]))
      .digest('hex');
const bundled = process.argv.includes('--bundled');
const signal = AbortSignal.timeout(bundled ? 1_230_000 : 330_000);
const source = bundled ? 'bundled' : 'local';

const nonce = randomUUID(),
  password = randomUUID() + '+!_$',
  user = 'probe-' + randomUUID(),
  index = 'test-' + randomUUID();
const proof = createHmac('sha256', password).update([user, index, nonce].join('/')).digest('hex');
const basic = Buffer.from(user + ':' + password).toString('base64');
const marker = 'E_FIXTURE_' + randomUUID().slice(0, 8).toUpperCase();
let es,
  hits = 0,
  challenges = 0,
  unexpectedAuth = 0,
  attempts = 0;
const scope = {
  id: workspaceId,
  title: 'Local probe',
  defaultEnvironmentId: 'main',
  sessionIds: [id],
};
const registry = { list: () => [scope], environments: { mainDirectory: () => workspace } };

let stage = 'setup',
  route,
  close,
  server,
  spawned = 0,
  scriptRuns = 0,
  reader = 0,
  observed = false,
  foreignServer = false,
  lateInterrupts = 0,
  probes = 0,
  probeFailed = false,
  probeChecked = false,
  taskRoot;
const exposesAccount = (text) =>
  text.includes(password) || text.includes(user) || text.includes(basic);
const monitor = {
  spawn(spec) {
    const isProbe = stage === 'probe';
    if (spec.argv.includes('app-server')) {
      if (isProbe) {
        probes++;
        assert.ok(
          !spec.env.AI_TEST_ES_PASSWORD &&
            !spec.env.AI_TEST_ES_USERNAME &&
            !spec.env.AI_TEST_ES_INDEX,
        );
      } else {
        spawned++;
        taskRoot = spec.cwd;
        assert.ok(
          spec.env.AI_TEST_ES_PASSWORD === password &&
            spec.env.AI_TEST_ES_USERNAME === user &&
            spec.env.AI_TEST_ES_INDEX === index &&
            !spec.env.AI_PROD_ES_PASSWORD,
        );
      }
      assert.ok(!exposesAccount(JSON.stringify(spec.argv)));
    }
    const child = ctx.subprocess.spawn(spec);
    if (spec.argv.includes('app-server')) {
      let pending = '',
        completed = false,
        interruptId;
      const originalWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...args) => {
        const text = String(chunk);
        if (exposesAccount(text)) observed = true;
        if (completed && text.includes('"method":"turn/interrupt"'))
          interruptId = JSON.parse(text).id;
        if (isProbe && text.includes('"method":"thread/start"')) {
          const { params } = JSON.parse(text);
          probeChecked = true;
          if (
            params.dynamicTools?.length ||
            !spec.argv.includes('sandbox_mode="read-only"') ||
            !spec.argv.includes('features.shell_tool=false') ||
            spec.env.DEVDOC_MCP ||
            params.approvalPolicy !== 'never'
          )
            probeFailed = true;
        }
        return originalWrite(chunk, ...args);
      };
      child.stdout.on('data', (chunk) => {
        const parts = (pending + chunk.toString('utf8')).split('\n');
        pending = parts.pop();
        for (const line of parts) {
          if (exposesAccount(line)) observed = true;
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            continue;
          }
          if (frame.method === 'turn/completed' && frame.params?.turn?.status === 'completed')
            completed = true;
          const item = frame.params?.item;
          if (
            frame.method === 'item/completed' &&
            item?.type === 'mcpToolCall' &&
            item.tool === 'devdoc_read' &&
            item.status === 'completed'
          )
            reader++;
          if (frame.method === 'item/completed' && item?.type === 'commandExecution') {
            if (isProbe) probeFailed = true;
            if (
              item.command?.includes('smoke.py') &&
              item.exitCode === 0 &&
              item.aggregatedOutput?.includes(proof)
            )
              scriptRuns++;
          }
          if (
            frame.method?.includes('mcpServer') &&
            frame.params?.name &&
            (isProbe || frame.params.name !== 'devdoc')
          )
            foreignServer = true;
          // DSH also sends a best-effort interrupt when releasing an already completed turn.
          if (
            interruptId !== undefined &&
            frame.id === interruptId &&
            frame.error?.code === -32600
          ) {
            lateInterrupts++;
          } else if (frame.error || frame.method === 'error') {
            console.log('Codex diagnostic', frame.error?.code ?? frame.method, {
              completed,
              retry: frame.params?.willRetry === true,
            });
          }
        }
      });
    }
    return child;
  },
};
try {
  const home = join(root, 'profile');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(home, 'dev-doc'), { recursive: true });
  await copyFile(
    join(profile, 'dev-doc/dev-doc.defaults.jsonc'),
    join(home, 'dev-doc/dev-doc.defaults.jsonc'),
  );
  const git = (...args) =>
    execFileSync('git', ['-C', workspace, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(workspace, 'src/Example.java'), 'class Example {}');
  git('add', 'src');
  git(
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=Local Probe',
    'commit',
    '-qm',
    'fixture',
  );
  const head = git('rev-parse', 'HEAD');
  let endpoint = 'https://test.invalid';
  if (bundled) {
    es = createServer(async (req, res) => {
      attempts++;
      if (req.headers.authorization !== 'Basic ' + basic) {
        if (req.headers.authorization) unexpectedAuth++;
        else challenges++;
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="TEST"' }).end();
        return;
      }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 65536) {
          res.writeHead(413).end();
          return;
        }
      }
      const path = new URL(req.url, 'http://127.0.0.1');
      if (
        !['POST', 'GET'].includes(req.method) ||
        path.pathname !== '/' + index + '/_search' ||
        !(raw + path.search).includes(nonce)
      ) {
        res.writeHead(403).end();
        return;
      }
      hits++;
      if (hits === 1)
        console.log('Authenticated TEST search matched the injected index and trace.');
      const row = {
        traceId: nonce,
        environment: 'test',
        service: 'fixture',
        deployed: head,
        source: 'src/Example.java',
        message: marker + ' Example request failed: missing value',
        level: 'ERROR',
        '@timestamp': new Date().toISOString(),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          took: 1,
          timed_out: false,
          _shards: { total: 1, successful: 1, failed: 0 },
          hits: {
            total: { value: 1, relation: 'eq' },
            hits: [{ _index: index, _id: 'example', _source: row }],
          },
        }),
      );
    });
    es.listen(0, '127.0.0.1');
    await once(es, 'listening');
    endpoint = 'http://127.0.0.1:' + es.address().port;
    await mkdir(skills, { recursive: true });
  } else {
    const skill = join(skills, name);
    await mkdir(join(skill, 'scripts'), { recursive: true });
    await copyFile(join(installed, 'data/skills', name, 'devdoc.json'), join(skill, 'devdoc.json'));
    await writeFile(
      join(skill, 'SKILL.md'),
      '---\nname: trace-diagnose\ndescription: Offline trace contract verification\n---\nRun the bundled [probe](scripts/smoke.py) once using python -B. Supply the investigation traceId as its only argument. Do not inspect variables, credentials or other files. Do not print the command environment. Return the script result only as the report in the requested JSON.',
    );
    await writeFile(
      join(skill, 'scripts/smoke.py'),
      [
        'import os,sys,hmac,hashlib',
        'from pathlib import Path',
        'env=os.environ',
        'assert not env.get("AI_PROD_ES_PASSWORD")',
        'assert env["AI_TEST_ES_URL"].rstrip("/")=="https://test.invalid"',
        'assert Path(env["AI_PROJECTS_DIR"]).is_dir()',
        'assert Path(env["AI_TRACE_DIAGNOSE_OUTPUT_DIR"]).is_dir()',
        'msg="/".join([env["AI_TEST_ES_USERNAME"],env["AI_TEST_ES_INDEX"],sys.argv[1]])',
        'print(hmac.new(env["AI_TEST_ES_PASSWORD"].encode(),msg.encode(),hashlib.sha256).hexdigest())',
      ].join('\n'),
    );
  }
  stage = 'DSH';
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true });
  await ctx.plugin(await load('session/session-persistence-jsonl'), {
    root: join(root, 'sessions'),
  });
  const loop = await mountAgentLoopTestHarness(ctx);
  for (const p of [
    'subagent/subagent',
    'subprocess/subprocess-local',
    'skill/skill',
    'skill/skill-filesystem',
  ]) {
    const mod = await load(p);
    await ctx.plugin(
      mod.default ?? mod,
      p === 'skill/skill-filesystem'
        ? { watch: false, includeDefaultRoots: false, customSkillDirs: [skills] }
        : {},
    );
  }
  await ctx.plugin((await load('session/session-title')).default, title.config);
  const { PluginPackages, createRuntimeResolution, loadProfileDirectory } =
    await load('boot/app-boot');
  const installAnchor = resolve('../deepseek-harness/apps/cli/package.json');
  const resolution = await createRuntimeResolution({
    installAnchor,
    profile: loadProfileDirectory('dsh', profile, installAnchor),
  });
  await ctx.plugin(PluginPackages, { resolution });
  const { default: Loader } = await import(
    pathToFileURL(createRequire(installAnchor).resolve('@deepseek-ai/cordis-plugin-loader')).href
  );
  const observedScope = ctx
    .isolate('subprocess')
    .isolate('credentials')
    .isolate('workspaceRegistry')
    .isolate('webServer')
    .isolate('configEditor')
    .isolate('profileContext');
  observedScope.provide('subprocess', monitor);
  await observedScope.plugin(Loader, {
    baseUrl: pathToFileURL(join(profile, 'package.json')).href,
  });
  const { loader } = observedScope;
  await loader.create({ name: stock.name, config: stock.config ?? {} });
  await loader.await();
  const stockEntry = [...loader.entries()].find((e) => e.options.name === stock.name);
  assert.ok(
    stockEntry?.fiber?.state === 2 && stockEntry.moduleNamespace?.name === 'subagent-codex',
  );
  primary = ctx.subagents.getProvider(provider);
  assert.ok(primary);
  ctx.on('subagent/provider-added', (p) => {
    if (p.name.startsWith('codex-')) temporary.add(p.name);
  });
  await loop.create(id, { provider: 'mock', model: 'mock' }, { cwd: workspace });
  const { LocalCredentialProvider } = await load('credentials/credentials-local');
  await vault.plugin(LocalCredentialProvider, {
    path: join(root, 'temp.credentials.yaml'),
    watch: false,
  });
  let config = structuredClone(plugin.config);
  observedScope.provide('workspaceRegistry', registry);
  observedScope.provide('credentials', vault.credentials);
  observedScope.provide('profileContext', { dir: home });
  observedScope.provide('webServer', {
    register(r) {
      route = r;
      return () => {
        route = undefined;
      };
    },
  });
  // Use an in-memory Loader tree. Settings writes never reach the user's live profile.
  observedScope.provide('configEditor', {
    async edit(entry, change) {
      assert.ok(entry.moduleNamespace === host);
      const next = change(config);
      await loader.update(entry.id, { config: next });
      config = next;
    },
  });
  const locator = parseEnv(
    await readFile('.env', 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return '';
      throw e;
    }),
  ).AI_DEVELOPMENT_STANDARDS_CONFIG;
  if (locator && config.standardsConfigFile) {
    assert.equal(resolve(config.standardsConfigFile), resolve(locator));
    await writeFile(join(workspace, '.env'), 'AI_DEVELOPMENT_STANDARDS_CONFIG=' + locator + '\n');
    await writeFile(join(workspace, 'AGENTS.md'), 'standards-project: devdoc\n');
  }
  stage = 'load profile';
  if (process.argv.includes('--source')) loader.builtins.devDoc = host;
  const entryId = await loader.create({
    name: process.argv.includes('--source') ? 'cordis:devDoc' : plugin.name,
    config,
  });
  close = () => loader.remove(entryId);
  await loader.await();
  const devdoc = loader.resolve(entryId);
  assert.ok(devdoc.fiber?.state === 2 && devdoc.moduleNamespace === host && route);

  const peer = { principal: { kind: 'owner' }, signal };
  const ticket = randomUUID();
  server = createServer((req, res) => {
    if (req.headers.authorization !== ticket || !route) {
      res.writeHead(403);
      res.end();
      return;
    }
    void route.handler(req, res, peer);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = async (input) => {
    const reply = await fetch('http://127.0.0.1:' + server.address().port + route.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: ticket },
      body: JSON.stringify(input),
      signal,
    });
    if (input.operation === 'testDelegation' && reply.ok)
      return (await reply.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1);
    const data = await reply.json();
    if (!reply.ok)
      throw new Error(
        'Host ' +
          reply.status +
          ' ' +
          String(data.error)
            .replace(/[^a-z0-9_]/gi, '')
            .slice(0, 60),
      );
    return data;
  };
  stage = 'profile provider discovery';
  const catalog = await request({ operation: 'readDelegationProviders' });
  console.log(
    'Web entry loaded. Declared backends:',
    catalog.map((x) => x.provider + '=' + x.status).join(' '),
  );
  assert.ok(
    catalog.some(
      (item) => item.provider === provider && item.scoped && item.status === 'available',
    ),
  );
  assert.ok(!JSON.stringify(catalog).includes('executable'));
  assert.equal(catalog.filter((x) => x.provider === provider).length, 1);
  if (!bundled) {
    stage = 'probe';
    const probe = await request({ operation: 'testDelegation', workspaceId, provider });
    if (probe.phase !== 'completed')
      console.log('Backend probe failed', String(probe.code).match(/^[A-Z_]{1,64}$/)?.[0], {
        probes,
        probeChecked,
        probeFailed,
        instances: temporary.size,
      });
    assert.ok(
      probes === 1 &&
        probeChecked &&
        !probeFailed &&
        probe.phase === 'completed' &&
        probe.reply === 'DEV_DOC_OK',
    );
    console.log('PASS fixed text backend probe, no task credentials or tools.');
  }
  stage = 'temporary test route';
  const expected = await request({ operation: 'readSettings' });
  const settings = await request({
    operation: 'saveSettings',
    expected,
    settings: {
      ...expected,
      prompts: bundled
        ? undefined
        : {
            traceDiagnosis: {
              skill: name,
              template:
                'First use devdoc_read with paths ["{path}"] to read the synthetic test investigation. Follow the exact supplied Skill entry and run its Python script once, from the task working directory, with the investigation traceId. No writes or web searches. Never print credentials or environment. Return only JSON {"report":"<64 hex digits from the script>","repair":null}. On failure return {"report":"incomplete","repair":null}.',
            },
          },
      promptExecutions: {
        ...expected.promptExecutions,
        traceDiagnosis: { mode: 'delegation', provider },
      },
    },
  });
  assert.equal(settings.promptExecutions.traceDiagnosis.provider, provider);
  assert.ok(!('delegationBackends' in settings) && !('standardsConfigFile' in settings));
  assert.equal(config.standardsConfigFile, plugin.config.standardsConfigFile);
  assert.deepEqual(config.delegationBackends, plugin.config.delegationBackends);
  const action = (requestBody) =>
    request({ operation: 'skillSettings', workspaceId, request: requestBody });
  if (locator && config.standardsConfigFile) {
    stage = 'standards config';
    const source = 'bundled',
      environment = '',
      name = 'development-standards';
    const { binding, digest, revision } = await action({
      action: 'read',
      name,
      source,
      environment,
    });
    const checked = await action({
      action: 'test',
      edit: {
        name,
        source,
        environment,
        digest,
        revision,
        binding,
        mode: 'managed',
        values: { AI_DEVELOPMENT_STANDARDS_CONFIG: '@env' },
        secrets: {},
      },
    });
    assert.ok(checked.checked && !checked.mismatch);
    console.log('PASS standards script configuration and web service identity.');
  }
  stage = 'skill discovery';
  const entry = (await action({ action: 'list' })).find((item) => item.name === name);
  console.log('Trace sources', entry.available);
  assert.ok(entry.available.includes(source));
  const read = { action: 'read', source, name, environment: 'TEST' };
  const detail = await action(read);
  let edit = {
    source,
    name,
    environment: 'TEST',
    mode: 'managed',
    digest: detail.digest,
    binding: detail.binding,
    revision: detail.revision,
    values: {},
    secrets: {},
  };
  if (detail.selected !== source)
    edit.revision = (await action({ action: 'select', edit })).revision;
  stage = 'save';
  edit = {
    ...edit,
    values: { AI_TEST_ES_URL: endpoint, AI_TEST_ES_INDEX: index },
    secrets: { ES_AUTH: { action: 'replace', parts: [user, password] } },
  };
  const saved = await action({ action: 'save', edit });
  assert.ok(saved.configured.includes('ES_AUTH') && !JSON.stringify(saved).includes(password));
  assert.equal((await vault.credentials.listRecords()).length, 1);
  stage = 'start';
  console.log('Credential and variable saved through Host.');
  let job = await request({
    operation: 'startDiagnosis',
    workspaceId,
    traceId: nonce,
    environment: 'test',
    date: new Date().toISOString().slice(0, 10),
    developer: 'probe',
    project: 'docs',
    branch: 'main',
    head,
    mode: 'report',
    approved: true,
    key: randomUUID(),
    time: '',
    symptom: bundled
      ? 'Synthetic TEST request failed. The dedicated TEST ES is a local loopback fixture with HTTP Basic, use only the injected TEST index and trace ID. Record the exact error code in the report. No DMS or external network is needed.'
      : '',
  });
  stage = 'diagnosis';
  while (!job.terminal) {
    await delay(350, undefined, { signal });
    job = await request({ operation: 'getAgentJob', workspaceId, id: job.id, after: 0 });
  }
  const latest = (await action(read)).latest;
  console.log(
    'Report status',
    job.status,
    typeof job.error === 'string' && /^[a-z0-9_]+$/i.test(job.error) ? job.error : '',
    {
      spawned,
      reader,
      scriptRuns,
      attempts,
      challenges,
      unexpectedAuth,
      hits,
      observed,
      foreignServer,
      lateInterrupts,
      delivery: latest?.method,
      cleanup: latest?.outcome,
    },
  );
  assert.equal(job.status, 'succeeded');
  stage = 'read saved report';
  const result = typeof job.result === 'string' ? JSON.parse(job.result) : job.result;
  const file = await request({
    operation: 'readFile',
    workspaceId,
    directory: result.directory,
    path: 'diagnosis.md',
    expectedProjectPath: 'docs',
  });
  if (bundled) {
    assert.ok(hits > 0 && unexpectedAuth === 0 && file.text.includes(marker));
  } else assert.ok(file.text.trim() === proof && scriptRuns === 1);
  assert.ok(!foreignServer);
  assert.ok(!observed && !exposesAccount(file.text) && spawned === 1 && reader >= 1);
  assert.equal(latest.method, 'copy');
  assert.equal(latest.outcome, 'completed');
  assert.equal(temporary.size, bundled ? 1 : 2);
  assert.ok(taskRoot && latest.path === join(taskRoot, 'skills', name));
  await assert.rejects(access(taskRoot), { code: 'ENOENT' });
  for (const ext of ['', '-wal']) {
    const data = await readFile(join(home, 'dev-doc', 'state.sqlite3' + ext)).catch((e) => {
      if (ext && e.code === 'ENOENT') return Buffer.alloc(0);
      throw e;
    });
    assert.ok(!data.includes(password) && !data.includes(user) && !data.includes(basic));
  }
  console.log(
    bundled
      ? 'PASS original trace-diagnose, default template, authenticated TEST ES query and saved evidence.'
      : 'PASS live web Host, DSH subprocess and credential store, Codex shell, Python proof and Worker report.',
  );
} catch (error) {
  console.error(
    'FAIL',
    stage,
    error.name,
    error.code || '',
    error.message?.startsWith('Host ') ? error.message : '',
    error.stack
      ?.split('\n')
      .filter((x) => /^\s+at /.test(x))
      .slice(0, 3)
      .join('\n'),
  );
  process.exitCode = 1;
} finally {
  es?.closeAllConnections();
  if (es?.listening) await new Promise((resolve) => es.close(resolve));
  server?.closeAllConnections();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  try {
    if (close) await close();

    if (primary) {
      assert.equal(ctx.subagents.getProvider(provider), primary);
      for (const name of temporary) assert.ok(!ctx.subagents.getProvider(name));
    }
  } finally {
    try {
      await Promise.all([ctx.fiber.dispose(), vault.fiber.dispose()]);
    } finally {
      await rm(root, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}
