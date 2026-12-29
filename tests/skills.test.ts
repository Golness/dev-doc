import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { traceVerifier } from '../src/host/skills/traceEvidence';
import { parseTraceRequest } from '../src/shared/trace';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { startWorker } from '../src/host/worker';
import { processService } from './helpers';
import { delegationServices } from './support/delegation';
import { PromptSkills } from '../src/host/execution/skills';
import { SkillManager } from '../src/host/skills/manager';
import { SkillStore, parseStored } from '../src/host/skills/store';
import { builtin, inspectDirectory } from '../src/host/skills/directory';
import { prepareTask, registerShell, type ShellScope } from '../src/host/skills/task';
import {
  declaration,
  dict,
  parseSkillDetail,
  parseSkillList,
  parseSkillReply,
  skillAction,
  type Edit,
} from '../src/shared/skills';
import { parseCommand } from '../src/shared/workspace';
import sample from './fixtures/skill-settings.json';

test('shared skill contract rejects conflicting bindings, unknown keys and unsafe overrides', async () => {
  const entry = {
    key: 'LEVEL',
    label: 'Level',
    type: 'integer',
    scope: 'workspace',
    kind: 'value',
    minimum: 1,
    maximum: 3,
    default: 2,
  };
  const schema = { schemaVersion: 1, variables: [entry] };
  assert.deepEqual(declaration(schema), schema);
  for (const item of [
    { key: 'PATH' },
    { key: 'AI_API_KEY' },
    { key: 'NODE_OPTIONS' },
    { key: '{ENV}_LEVEL' },
    { default: '2' },
    { default: 4 },
    { maximum: 0 },
    { eval: 'x' },
  ])
    assert.throws(() => declaration({ ...schema, variables: [{ ...entry, ...item }] }));
  assert.throws(() => declaration({ ...schema, variables: [entry, entry] }));
  const command = { operation: 'skillSettings', workspaceId: 'w', request: { action: 'list' } };
  assert.deepEqual(parseCommand(command), command);
  assert.throws(() => parseCommand({ ...command, workspace: '/forged' }));
  assert.throws(() => skillAction({ action: 'list', extra: true }));
  const parsed = parseStored(sample.reply);
  assert.deepEqual(parsed, { revision: 1, state: { source: 'bundled', profiles: {} } });
  const store = new SkillStore(async (input) => {
    assert.deepEqual(input, sample.request);
    return sample.reply;
  }, undefined);
  await store.read(
    delegationServices('w', '/demo').workspace,
    'trace-diagnose',
    AbortSignal.timeout(5000),
    { expected: 0, state: { source: 'bundled', profiles: {} } },
  );
});

test('managed skill catalog and execution honor unavailable selected local entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dev-doc-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'asd-ste100',
    path = join(root, 'SKILL.md'),
    signal = AbortSignal.timeout(10000);
  await writeFile(path, '---\nname: asd-ste100\ndescription: test\n---\nLocal text');
  const item = { name, path, invocation: { userInvocable: true } };
  let entries = [item],
    selected = 'local';
  const store = new SkillStore(
    async () => ({
      kind: 'skillSettings',
      revision: 1,
      document: JSON.stringify({ source: selected, profiles: {} }),
      conflict: false,
    }),
    undefined,
  );
  const w = delegationServices('w', root).workspace;
  const manager = new SkillManager(
    store,
    async () => entries,
    async () => undefined,
  );
  const skills = new PromptSkills();
  skills.manage(manager, () => w);
  assert.equal((await skills.preview(root, name, signal)).content, 'Local text');
  for (const invalid of [
    [],
    [item, item],
    [{ ...item, path: 'SKILL.md' }],
    [{ ...item, path: join(root, 'missing', 'SKILL.md') }],
  ]) {
    entries = invalid;
    assert.ok(!(await skills.list(root, signal)).includes(name));
    await assert.rejects(skills.preview(root, name, signal));
  }
  entries = [item];
  const read = async () =>
    parseSkillDetail(
      await manager.action(w, { action: 'read', name, source: 'local', environment: '' }, signal),
    );
  const before = await read();
  const moved = await mkdtemp(join(tmpdir(), 'dev-doc-alternate-'));
  t.after(() => rm(moved, { recursive: true, force: true }));
  const alternate = join(moved, 'SKILL.md');
  await writeFile(alternate, await readFile(path));
  entries = [{ ...item, path: alternate }];
  const after = await read();
  assert.equal(after.digest, before.digest);
  assert.notEqual(after.binding, before.binding);
  await assert.rejects(
    manager.action(w, { action: 'select', edit: { ...before, secrets: {} } }, signal),
  );
  selected = 'bundled';
  assert.ok((await skills.list(root, signal)).includes(name));
  assert.notEqual((await skills.preview(root, name, signal)).content, 'Local text');
});

test('complete directory checks and scoped shell overlays survive concurrency and cancellation', async (t) => {
  const owner = new AbortController(),
    s = owner.signal;
  const directory = await builtin('asd-ste100', s);
  assert.ok(directory.files.some((x) => x.path === 'scripts/ste-lint.py'));
  const root = await mkdtemp(join(tmpdir(), 'dev-doc-skill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'SKILL.md'), '---\nname: fixture\ndescription: test\n---\nTest');
  await writeFile(
    join(root, 'devdoc.json'),
    JSON.stringify({
      schemaVersion: 1,
      variables: [
        {
          key: 'FIXTURE',
          type: 'api-key',
          kind: 'credential',
          scope: 'workspace',
          label: 'Fixture',
        },
      ],
    }),
  );
  const local = await inspectDirectory(root, 'fixture', s, 'local');
  const setup = {
    directory: local,
    workspace: root,
    project: '',
    revision: 1,
    sensitive: ['FIXTURE'],
  };
  let resolve: Parameters<ShellScope['shellEnv']['register']>[0]['resolve'] = () => ({});
  let dispose = () => {};
  registerShell({
    shellEnv: {
      register(c) {
        resolve = c.resolve;
        return () => {};
      },
    },
    effect(create) {
      dispose = create();
    },
  });
  t.after(() => dispose());
  const agents = [{}, {}],
    values = [randomUUID(), randomUUID()];
  const tasks = await Promise.all(
    values.map((FIXTURE) => prepareTask({ ...setup, values: { FIXTURE } }, s)),
  );
  t.after(() => Promise.all(tasks.map((x) => x.teardown())).then(() => {}));
  const release = tasks.map((task, i) => task.bind(agents[i]));
  assert.deepEqual(resolve({ agent: {} }), {});
  for (const [i, task] of tasks.entries()) {
    assert.equal(JSON.parse(resolve({ agent: agents[i] }).DSH_DEVDOC_TASK).FIXTURE, values[i]);
    assert.equal(task.leaks(values[i]), true);
    assert.equal(task.leaks(values[1 - i]), false);
    assert.equal(task.accepts('pwsh', { command: 'Get-ChildItem Env:' }), false);
    const launch = await task.launch(directory.root, false);
    assert.ok(!launch.prefix.includes(values[i]) && !launch.prefix.includes('skill://'));
    assert.ok(launch.prefix.includes('./skills/fixture/SKILL.md'));
    assert.equal(launch.env.FIXTURE, values[i]);
    assert.equal(
      (await inspectDirectory(join(launch.cwd, 'skills/fixture'), 'fixture', s, 'local')).digest,
      local.digest,
    );
    assert.match((await task.launch(root)).prefix, /by name/);
  }
  const retired = await tasks[0].launch(root);
  assert.throws(() => tasks[1].bind(agents[0]));
  await tasks[0].teardown();
  assert.deepEqual(resolve({ agent: agents[0] }), {});
  assert.deepEqual(retired.env, {});
  await assert.rejects(tasks[0].launch(root));
  assert.throws(() => tasks[0].bind(agents[0]));
  release[0]();
  assert.deepEqual(resolve({ agent: agents[0] }), {});
  owner.abort();
  assert.deepEqual(resolve({ agent: agents[1] }), {});
  release[1]();
  await assert.rejects(tasks[1].launch());
  await tasks[0].teardown();
  await assert.rejects(access(tasks[0].root));
  await writeFile(join(root, '.env'), 'private');
  await assert.rejects(inspectDirectory(root, 'fixture', AbortSignal.timeout(2000), 'local'));
});

test('managed skill Trace evidence rejects conflicting identities and incomplete results', async (t) => {
  const input = parseTraceRequest({
    operation: 'startDiagnosis',
    workspaceId: 'w',
    traceId: 'fixture-id',
    environment: 'test',
    date: '2026-12-24',
    developer: 'author',
    project: 'docs',
    branch: 'main',
    head: 'a'.repeat(40),
    mode: 'repair',
    approved: true,
    key: randomUUID(),
    time: '',
    symptom: 'Error',
  });
  const claim = {
    source: 'src/Example.java',
    expected: 'throw example',
    service: 'billing',
    evidence: 'example failed',
  };
  const event = {
    traceId: input.traceId,
    environment: 'test',
    service: claim.service,
    deployed: input.head,
    '@timestamp': '2026-12-24T08:30:00Z',
    source: claim.source,
    message: claim.evidence,
    event: 'error',
    complete: true,
  };
  let rows: unknown[] = [event],
    early = false,
    index = 'logs-test';
  const server = createServer((request, response) => {
    request.resume();
    response.end(
      JSON.stringify({
        timed_out: false,
        terminated_early: early,
        _shards: { failed: 0 },
        hits: {
          total: { value: rows.length, relation: 'eq' },
          hits: rows.map((_source) => ({ _index: index, _source })),
        },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const verify = traceVerifier({
    AI_TEST_ES_URL: 'http://127.0.0.1:' + addr.port,
    AI_TEST_ES_INDEX: 'logs-*',
    AI_TEST_ES_USERNAME: 'fixture',
    AI_TEST_ES_PASSWORD: randomUUID(),
  });
  const check = () => verify(input, claim, AbortSignal.timeout(3000));
  assert.equal(await check(), true);
  early = true;
  await assert.rejects(check());
  early = false;
  index = 'logs-prod';
  await assert.rejects(check());
  index = 'logs-test';
  for (const invalid of [
    { trace: { id: 'different' } },
    { service: { name: claim.service, environment: 'prod' } },
    { service: { name: claim.service, version: 'b'.repeat(40) } },
    { '@timestamp': '2026' },
    { '@timestamp': '2026-02-30T00:00:00Z' },
  ]) {
    rows = [{ ...event, ...invalid }];
    await assert.rejects(check());
  }
  const incomplete = { ...event, complete: false };
  rows = [incomplete, { ...event, service: 'unrelated' }];
  assert.equal(await check(), false);
  rows = [
    incomplete,
    { ...incomplete, event: 'start', '@timestamp': '2026-12-24T08:29:00Z' },
    { ...incomplete, event: 'end', '@timestamp': '2026-12-24T08:31:00Z' },
  ];
  assert.equal(await check(), true);
});

test('real Worker saves only references and isolates source, endpoint, .env, PROD and standards identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dev-doc-variables-'));
  const project = join(root, 'workspace');
  await mkdir(project);
  const db = join(root, 'state.sqlite3');
  const worker = await startWorker(
    processService().service,
    process.env.DEVDOC_PACKAGE_ROOT ?? process.cwd(),
    db,
  );
  t.after(async () => {
    await worker.close();
    await rm(root, { recursive: true, force: true });
  });
  const signal = AbortSignal.timeout(20000),
    w = delegationServices('w', project).workspace;
  const records = new Map<string, unknown>();
  const secret = randomUUID(),
    original = randomUUID(),
    apiKey = randomUUID();
  const store = new SkillStore(
    (input, s) => {
      for (const value of [secret, original, apiKey])
        assert.ok(!JSON.stringify(input).includes(value));
      return worker.request(input, s);
    },
    {
      async modifyRecord(k, f) {
        const data = await f(records.get(k));
        records.set(k, data);
        return data;
      },
      async readRecord(k) {
        return records.get(k);
      },
    },
  );
  const connection = { baseUrl: 'http://localhost:1933', account: 'tenant', user: 'alice' };
  let trusted: string | undefined;
  const manager = new SkillManager(
    store,
    async () => [],
    async () => connection,
    new Set(),
    () => trusted,
  );
  const name = 'trace-diagnose',
    source = 'bundled' as const,
    environment = 'TEST';
  assert.equal(
    parseSkillList(await manager.action(w, { action: 'list' }, signal)).filter((x) => x.healthy)
      .length,
    3,
  );
  const read = async () =>
    parseSkillDetail(
      await manager.action(w, { action: 'read', name, source, environment }, signal),
    );
  const saved = await read();
  const edit: Edit = {
    name,
    source,
    environment,
    digest: saved.digest,
    binding: saved.binding,
    revision: saved.revision,
    mode: 'managed',
    values: { AI_TEST_ES_URL: 'https://logs.example.invalid', AI_TEST_ES_INDEX: 'test-logs' },
    secrets: { ES_AUTH: { action: 'replace', parts: ['fixture', secret] } },
  };
  const submit = (next: Edit, action: 'save' | 'test' = 'save') =>
    manager.action(w, skillAction({ action, edit: next }), signal);
  const envFile = join(project, '.env');
  await writeFile(
    envFile,
    'AI_TEST_ES_URL=https://other.invalid\nAI_TEST_ES_INDEX=test-compat\nAI_NONPROD_ES_USERNAME=shared\nAI_NONPROD_ES_PASSWORD=' +
      original +
      '\nAI_OPENVIKING_API_KEY=' +
      apiKey,
  );
  assert.equal(parseSkillDetail(await submit(edit, 'test')).checked, true);
  assert.equal(records.size, 0);
  const result = parseSkillDetail(await submit(edit));
  assert.deepEqual(result.configured, ['ES_AUTH']);
  for (const invalid of [
    { environment: 'MISSING' },
    { configured: ['AI_TEST_ES_URL'] },
    { values: { AI_TRACE_DIAGNOSE_OUTPUT_DIR: 'out' } },
    { reusable: { PROD: 'https://other.invalid' } },
  ])
    assert.throws(() => parseSkillDetail({ ...result, ...invalid }));
  for (const invalid of [
    { revision: result.revision + 1 },
    { environment: 'DEV' },
    { source: 'local' },
    { checked: true },
  ])
    assert.throws(() => parseSkillReply({ action: 'save', edit }, { ...result, ...invalid }));
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(records.size, 1);
  await assert.rejects(submit(edit));
  const savedEdit = { ...edit, revision: result.revision, secrets: {} };
  await assert.rejects(
    submit({ ...savedEdit, values: { ...edit.values, AI_TEST_ES_URL: 'https://other.invalid' } }),
  );
  await assert.rejects(
    submit({ ...savedEdit, values: { ...edit.values, AI_TEST_ES_INDEX: 'prod-*' } }),
  );
  for (const AI_TEST_ES_INDEX of ['logs-prod*', 'logs-pre*'])
    await assert.rejects(submit({ ...savedEdit, values: { ...edit.values, AI_TEST_ES_INDEX } }));
  for (const AI_TEST_ES_URL of ['https://logs.invalid/PROD', 'https://logs.invalid/%70rod/'])
    await assert.rejects(
      submit({ ...edit, revision: result.revision, values: { ...edit.values, AI_TEST_ES_URL } }),
    );
  const [[recordId, record]] = records;
  records.set(recordId, {
    ...dict(record),
    payload: { ...dict(dict(record).payload), token: JSON.stringify(['fixture']) },
  });
  await assert.rejects(submit(savedEdit, 'test'));
  records.set(recordId, record);
  const resolve = async () => {
    const item = await manager.resolve(w, name, signal);
    assert.ok(item);
    return item;
  };
  const pinned = await resolve();
  await assert.rejects(pinned.setup('PROD', signal));
  assert.equal((await pinned.setup('TEST', signal)).values.AI_TEST_ES_PASSWORD, secret);
  const bindingFor = async (environment: string) =>
    parseSkillDetail(await manager.action(w, { action: 'read', name, source, environment }, signal))
      .binding;
  const share: Edit = {
    ...savedEdit,
    environment: 'PRE',
    binding: await bindingFor('PRE'),
    values: { AI_PRE_ES_URL: edit.values.AI_TEST_ES_URL, AI_PRE_ES_INDEX: 'pre-logs' },
    secrets: { ES_AUTH: { action: 'share', from: 'TEST' } },
  };
  await assert.rejects(
    submit({
      ...share,
      environment: 'PROD',
      binding: await bindingFor('PROD'),
      values: { AI_PROD_ES_URL: 'https://test.example.invalid' },
    }),
  );
  await assert.rejects(
    submit({ ...share, values: { ...share.values, AI_PRE_ES_URL: 'https://another.invalid' } }),
  );
  const shared = parseSkillDetail(await submit(share));
  const sharedSetup = await (await resolve()).setup('PRE', signal);
  assert.equal(sharedSetup.values.AI_PRE_ES_PASSWORD, secret);
  assert.equal(sharedSetup.values.AI_TEST_ES_PASSWORD, undefined);
  const compat = parseSkillDetail(
    await submit({ ...savedEdit, revision: shared.revision, mode: 'compat' }),
  );
  const active = await resolve();
  assert.equal((await active.setup('TEST', signal)).values.AI_TEST_ES_PASSWORD, original);
  await writeFile(envFile, '\nAI_TEST_ES_PASSWORD=\n', { flag: 'a' });
  await assert.rejects(active.setup('TEST', signal));
  const keys = ['AI_TEST_ES_USERNAME', 'AI_TEST_ES_PASSWORD', 'AI_TEST_ES_URL'];
  const previous = keys.map((k) => process.env[k]);
  try {
    process.env.AI_TEST_ES_USERNAME = 'fixture';
    process.env.AI_TEST_ES_PASSWORD = secret;
    process.env.AI_TEST_ES_URL = 'https://intended.invalid';
    await writeFile(
      envFile,
      'AI_TEST_ES_URL=https://other.invalid\nAI_TEST_ES_INDEX=test-compat\nAI_OPENVIKING_API_KEY=' +
        apiKey,
    );
    await assert.rejects(active.setup('TEST', signal));
    process.env.AI_TEST_ES_URL = 'https://other.invalid/';
    assert.equal((await active.setup('TEST', signal)).values.AI_TEST_ES_PASSWORD, secret);
  } finally {
    keys.forEach((k, i) => {
      if (previous[i] === undefined) delete process.env[k];
      else process.env[k] = previous[i];
    });
  }
  await submit({ ...savedEdit, revision: compat.revision });
  assert.equal((await (await resolve()).setup('TEST', signal)).values.AI_TEST_ES_PASSWORD, secret);
  await submit({
    ...savedEdit,
    revision: (await read()).revision,
    secrets: { ES_AUTH: { action: 'clear' } },
  });
  await assert.rejects((await resolve()).setup('TEST', signal));
  assert.equal((await pinned.setup('TEST', signal)).values.AI_TEST_ES_PASSWORD, secret);
  assert.equal(records.size, 1);
  await writeFile(join(project, 'AGENTS.md'), 'standards-project: demo\n');
  await writeFile(
    join(project, 'standards.json'),
    JSON.stringify({ repo: '.', account: 'tenant', user: 'alice', url: connection.baseUrl }),
  );
  const standards = 'development-standards';
  const detail = parseSkillDetail(
    await manager.action(w, { action: 'read', name: standards, source, environment: '' }, signal),
  );
  assert.equal(detail.project, 'demo');
  const standardsEdit = {
    ...savedEdit,
    name: standards,
    digest: detail.digest,
    binding: detail.binding,
    environment: '',
    revision: 0,
    values: { AI_DEVELOPMENT_STANDARDS_CONFIG: 'standards.json' },
  };
  const outside = join(root, 'outside.json');
  const indirect = { ...standardsEdit, values: { AI_DEVELOPMENT_STANDARDS_CONFIG: '@env' } };
  const external = { repo: '.', account: 'tenant', user: 'alice', url: 'http://127.0.0.1:1933' };
  await writeFile(outside, JSON.stringify(external));
  await writeFile(envFile, '\nAI_DEVELOPMENT_STANDARDS_CONFIG=' + outside + '\n', { flag: 'a' });
  await assert.rejects(submit(indirect, 'test'));
  trusted = join(root, 'other.json');
  await assert.rejects(submit(indirect, 'test'));
  trusted = outside;
  assert.equal(parseSkillDetail(await submit(indirect, 'test')).checked, true);
  await assert.rejects(
    submit({ ...standardsEdit, values: { AI_DEVELOPMENT_STANDARDS_CONFIG: outside } }, 'test'),
  );
  for (const mismatch of [
    { url: 'http://127.0.0.1:1934' },
    { account: 'other' },
    { user: 'other' },
  ]) {
    await writeFile(outside, JSON.stringify({ ...external, ...mismatch }));
    await assert.rejects(submit(indirect, 'test'));
  }
  await submit(standardsEdit);
  const selected = await manager.resolve(w, standards, signal);
  assert.ok(selected);
  const task = await prepareTask(await selected.setup('', signal), signal);
  try {
    const launch = await task.launch();
    const copy = await readFile(launch.env.AI_DEVELOPMENT_STANDARDS_CONFIG, 'utf8');
    assert.ok(!copy.includes(apiKey) && !launch.prefix.includes(apiKey));
    assert.equal(launch.env.AI_OPENVIKING_API_KEY, apiKey);
    const canonicalProject = await import('node:fs/promises').then(({ realpath }) =>
      realpath(project),
    );
    const mapped = await task.launch(undefined, false, {
      path: (local) =>
        local === canonicalProject
          ? '/task/standards-repo'
          : '/task/' + local.slice(task.root.length + 1).replaceAll('\\', '/'),
      service: () => 'https://standards.example.invalid',
    });
    const projected = JSON.parse(
      await readFile(launch.env.AI_DEVELOPMENT_STANDARDS_CONFIG, 'utf8'),
    );
    assert.equal(projected.url, 'https://standards.example.invalid/');
    assert.equal(projected.repo, '/task/standards-repo');
    assert.equal(mapped.env.AI_DEVELOPMENT_STANDARDS_CONFIG, '/task/standards.json');
    assert.ok(!mapped.prefix.includes(task.root));
    assert.ok(mapped.prefix.includes('/task/skills/development-standards/SKILL.md'));
    assert.equal(JSON.parse(copy).user, 'alice');
  } finally {
    await task.teardown();
  }
  connection.user = 'bob';
  await assert.rejects(selected.setup('', signal));
  await writeFile(
    join(project, 'standards.json'),
    JSON.stringify({ repo: '.', account: 'tenant', user: 'bob', url: connection.baseUrl }),
  );
  await assert.rejects(submit({ ...standardsEdit, revision: 1 }));
  await assert.rejects(selected.setup('', signal));
  for (const path of [db, db + '-wal']) {
    const data = await readFile(path).catch(() => Buffer.alloc(0));
    for (const value of [secret, original, apiKey]) assert.ok(!data.includes(value));
  }
});
