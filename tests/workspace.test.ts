import { createHash } from 'node:crypto';
import { parseSummary } from '../src/shared/overview';
import sample from './fixtures/overview-contract.json';
import { parseProject } from '../src/shared/ruleProject';
import { parseSelection } from '../src/shared/applicableRules';
import { storedPart, replacementCommand, importedRequirement } from '../src/shared/yunxiao';
import { requirementDestination } from '../src/client/requirementTarget';
import { defaults } from '../src/shared/defaults';
import { AppError } from '../src/shared/errors';
import { PROTOCOL_VERSION } from '../src/shared/protocol';
import { parseImageStored, parseImage } from '../src/shared/images';
import {
  parseManagement,
  mergeManagement,
  parseRuntime,
  parseDoctor,
} from '../src/shared/openvikingManagement';
import ovSamples from './fixtures/openviking-contract.json';
import {
  parseOpenVikingDraft,
  mergeOpenViking,
  parseOpenVikingCheck,
  parseImportStatus,
  parseImportSnapshot,
  parseStandards,
} from '../src/shared/openviking';
import { fileFormat } from '../src/shared/fileFormats';
import { parseFiles, parseFile, verifyEntryChange } from '../src/shared/files';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { startWorker, frame } from '../src/host/worker';
import { parseCommand, parseSnapshot } from '../src/shared/workspace';
import { processService } from './helpers';
import { parseContext, parseCreated } from '../src/shared/workspace';
import { parseCreationInput } from '../src/shared/workspace';
import { branchName } from '../src/shared/branch';
import { PassThrough } from 'node:stream';
import { readPrivateFrame, FRAME_LIMIT } from '../src/host/private-frame';

const packageRoot = process.env.DEVDOC_PACKAGE_ROOT ?? process.cwd();

test('overview is scoped, bounded, and excludes content and untrusted destinations', () => {
  const row = sample.response.rows[0];
  assert.deepEqual(parseSummary(sample.response, 0), sample.response);
  for (const extra of [
    { done: 3 },
    { stage: 'invalid' },
    { reason: 'published' },
    { path: '../需求文档.md' },
    { text: 'secret' },
  ]) {
    assert.throws(() => parseSummary({ ...sample.response, rows: [{ ...row, ...extra }] }, 0));
  }
  assert.throws(() => parseSummary({ ...sample.response, next: 2 }, 2));
  assert.throws(() => parseSummary({ ...sample.response, rows: Array(21).fill(row) }, 0));
  const command = { operation: 'deliveryOverview', workspaceId: 'a', after: 0 };
  assert.deepEqual(parseCommand(command), command);
  assert.throws(() => parseCommand({ ...command, workspace: 'C:/sandbox/demo-library' }));
});

test('update requires a valid saved Yunxiao workitem binding', () => {
  const item = { serialNumber: 'DEMO-10001', id: 'abc', subject: 'docs' };
  const raw = (workitem: unknown) => JSON.stringify({ workitem });
  assert.deepEqual(importedRequirement(raw(item)), {
    serial: item.serialNumber,
    itemId: item.id,
    subject: item.subject,
  });
  for (const serialNumber of [['DEMO-10001'], 'wrong', 'DEMO-1 / 2'])
    assert.equal(importedRequirement(raw({ ...item, serialNumber })), undefined);
  for (const value of [
    '{',
    '{}',
    'null',
    raw({ serialNumber: item.serialNumber }),
    raw({ ...item, id: 'a/b' }),
    raw({ ...item, subject: '' }),
  ])
    assert.equal(importedRequirement(value), undefined);
});

test('private frame reads fragmented headers and payloads and releases listeners', async () => {
  const stream = new PassThrough();
  const result = readPrivateFrame(stream, new AbortController().signal);
  const bytes = frame({ type: 'ready', text: '文档' });
  for (const part of [
    bytes.subarray(0, 1),
    bytes.subarray(1, 3),
    bytes.subarray(3, 6),
    bytes.subarray(6),
  ]) {
    stream.write(part);
  }
  assert.deepEqual(await result, { type: 'ready', text: '文档' });
  assert.equal(stream.listenerCount('data'), 0);
  assert.equal(stream.listenerCount('error'), 0);
  stream.destroy();
});

test('private frame rejects invalid budgets, trailing data, encoding, EOF and cancellation', async () => {
  const header = (length: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(length);
    return bytes;
  };
  const invalid = [
    header(0),
    header(FRAME_LIMIT + 1),
    Buffer.alloc(FRAME_LIMIT + 5),
    Buffer.concat([frame({ ok: true }), Buffer.from([0])]),
    Buffer.concat([header(2), Buffer.from([0xff, 0xff])]),
  ];
  for (const bytes of invalid) {
    const stream = new PassThrough();
    const result = readPrivateFrame(stream, new AbortController().signal);
    const rejected = assert.rejects(result);
    stream.end(bytes);
    await rejected;
    assert.equal(stream.listenerCount('data'), 0);
    stream.destroy();
  }
  const incomplete = new PassThrough();
  const ended = assert.rejects(
    readPrivateFrame(incomplete, new AbortController().signal),
    /WORKER_CLOSED/,
  );
  incomplete.end(header(10));
  await ended;
  const controller = new AbortController();
  const stream = new PassThrough();
  const aborted = assert.rejects(readPrivateFrame(stream, controller.signal), /stop/);
  controller.abort(new Error('stop'));
  await aborted;
  assert.equal(stream.listenerCount('data'), 0);
  stream.destroy();
});

test('private frames count escaped JSON and UTF-8 bytes using shared budget samples', async () => {
  const samples = JSON.parse(await readFile('tests/fixtures/frames-contract.json', 'utf8'));
  for (const sample of samples.cases) {
    const value = { text: sample.text.repeat(sample.repeat) };
    if (sample.accepted) {
      const bytes = frame(value);
      assert.equal(bytes.readUInt32BE(), bytes.length - 4);
      assert.ok(bytes.length <= 65540);
      assert.deepEqual(JSON.parse(bytes.subarray(4).toString('utf8')), value);
    } else {
      assert.throws(() => frame(value), /INVALID_FRAME/);
    }
  }
});

for (const branchKind of ['feature', 'hotfix'] as const) {
  test(`real Worker creates and locates ${branchKind} branches`, { timeout: 20_000 }, async () => {
    const temp = await mkdtemp(join(tmpdir(), 'devdoc-branch-'));
    const workspace = join(temp, 'repo');
    await mkdir(workspace);
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
        { cwd: workspace, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    git('init', '--initial-branch=develop');
    git('config', 'user.name', 'alice');
    git('config', 'user.email', 'alice@example.invalid');
    git('commit', '--allow-empty', '-m', 'initial');
    const { service } = processService();
    const worker = await startWorker(service, packageRoot, join(temp, 'state.sqlite3'));
    const signal = AbortSignal.timeout(15_000);
    try {
      const context = parseContext(
        await worker.request(
          {
            operation: 'creationContext',
            id: 'a',
            workspace,
          },
          signal,
        ),
      );
      const input = {
        developer: 'alice',
        date: '2026-12-14',
        title: `${branchKind} 修复!`,
        createBranch: true,
        branchKind,
        expectedBranch: context.branch,
        expectedHead: context.head,
        expectedProjectPath: context.snapshot.projectPath,
      };
      assert.equal(context.branch, 'develop');
      assert.equal(context.existingDirectory, null);
      const created = parseCreated(
        await worker.request(
          {
            operation: 'createDirectory',
            id: 'a',
            workspace,
            input,
          },
          signal,
        ),
      );
      assert.equal(
        created.branch,
        branchName(branchKind, input.developer, input.date, input.title),
      );
      assert.equal(git('branch', '--show-current').trim(), created.branch);
      const located = parseContext(
        await worker.request(
          {
            operation: 'creationContext',
            id: 'a',
            workspace,
          },
          signal,
        ),
      );
      assert.equal(located.identity?.branchKind, branchKind);
      assert.equal(located.existingDirectory, created.directory);
      const target = requirementDestination(located);
      assert.ok(target);
      assert.equal(target.path, `${located.identity?.title}-需求文档.md`);
      assert.equal(target.directory, created.directory);
      for (const changed of [
        context,
        { ...located, ambiguous: true },
        { ...located, existingDirectory: 'elsewhere' },
        { ...located, snapshot: { ...located.snapshot, projectPath: 'other' } },
      ])
        assert.throws(() => requirementDestination(changed, target), /GIT_CHANGED/);
      const writing = {
        operation: 'writeFile',
        id: 'a',
        workspace,
        directory: created.directory,
        path: `${located.identity?.title}-需求文档.md`,
        text: '# Writing',
        expectedText: null,
        expectedProjectPath: context.snapshot.projectPath,
        expectedBranch: created.branch,
      };
      assert.equal(parseFile(await worker.request(writing, signal)).text, '# Writing');
      await assert.rejects(worker.request(writing, signal), /FILE_CHANGED/);
      const flowScope = createHash('sha256')
        .update(JSON.stringify(['owner', 'a', workspace]))
        .digest('hex');
      const summary = await worker.agentJobs(
        {
          scope: flowScope,
          command: {
            op: 'overview',
            id: 'a',
            workspace,
            project: writing.expectedProjectPath,
            after: 0,
          },
        },
        signal,
      );
      const tracked = parseSummary(summary, 0).rows;
      assert.equal(tracked.length, 1);
      assert.equal(tracked[0].path, writing.path);
      assert.equal(tracked[0].reason, 'saved');
      assert.equal(
        parseFile(
          await worker.request(
            { ...writing, text: '# Updated', expectedText: '# Writing' },
            signal,
          ),
        ).text,
        '# Updated',
      );
      assert.equal(
        await readFile(
          join(workspace, writing.expectedProjectPath, writing.directory, writing.path),
          'utf8',
        ),
        '# Updated',
      );
      git('switch', 'develop');
      const switched = parseContext(
        await worker.request({ operation: 'creationContext', id: 'a', workspace }, signal),
      );
      assert.throws(() => requirementDestination(switched, target), /GIT_CHANGED/);
      await assert.rejects(
        worker.request({ ...writing, text: 'wrong branch', expectedText: '# Updated' }, signal),
        /GIT_CHANGED/,
      );
      assert.equal(git('symbolic-ref', '--short', 'HEAD').trim(), 'develop');
    } finally {
      await worker.close();
      await rm(temp, { recursive: true, force: true });
    }
  });
}

test('branch creation follows shared Rust and TS contract samples', async () => {
  const samples = JSON.parse(await readFile('tests/fixtures/branch-contract.json', 'utf8'));
  for (const sample of samples.valid) {
    const input = parseCreationInput(sample.input);
    assert.equal(
      branchName(input.branchKind, input.developer, input.date, input.title),
      sample.branch,
    );
  }
  for (const branchKind of samples.invalidKinds) {
    assert.throws(() => parseCreationInput({ ...samples.valid[0].input, branchKind }));
  }
  const { branchKind, ...missing } = samples.valid[0].input;
  assert.throws(() => parseCreationInput(missing));
});

test(
  'new Worker commands create a directory in the saved project path and reject stale input and duplicates',
  { timeout: 20_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'devdoc-create-'));
    const workspace = join(temp, 'workspace');
    await mkdir(workspace);
    const { service } = processService();
    const worker = await startWorker(service, packageRoot, join(temp, 'state.sqlite3'));
    const signal = AbortSignal.timeout(15_000);
    try {
      await worker.request(
        { operation: 'setProjectPath', id: 'a', workspace, projectPath: 'notes/specs' },
        signal,
      );
      const scope = createHash('sha256')
        .update(JSON.stringify(['owner', 'a', workspace]))
        .digest('hex');
      const command = { ...sample.request.command, workspace, project: 'notes/specs' };
      assert.deepEqual(
        parseSummary(await worker.agentJobs({ scope, command }, signal), 0).rows,
        [],
      );
      await assert.rejects(
        worker.agentJobs({ scope, command: { ...command, id: 'other' } }, signal),
      );
      const context = parseContext(
        await worker.request({ operation: 'creationContext', id: 'a', workspace }, signal),
      );
      assert.equal(context.repository, false);
      assert.equal(context.snapshot.projectPath, 'notes/specs');
      const input = {
        developer: 'alice',
        date: '2026-12-14',
        title: '新文档',
        createBranch: false,
        branchKind: 'feature',
        expectedBranch: context.branch,
        expectedHead: context.head,
        expectedProjectPath: context.snapshot.projectPath,
      };
      await assert.rejects(
        worker.request(
          {
            operation: 'createDirectory',
            id: 'a',
            workspace,
            input: { ...input, expectedProjectPath: 'docs' },
          },
          signal,
        ),
        /GIT_CHANGED/,
      );
      await assert.rejects(
        worker.request(
          {
            operation: 'createDirectory',
            id: 'a',
            workspace,
            input: { ...input, developer: '../escape' },
          },
          signal,
        ),
        /INVALID_PATH/,
      );
      const created = parseCreated(
        await worker.request({ operation: 'createDirectory', id: 'a', workspace, input }, signal),
      );
      assert.equal(created.directory, 'alice/2026-12-14-新文档');
      assert.equal(created.branchCreated, false);
      const snapshot = parseSnapshot(
        await worker.request({ operation: 'inspect', id: 'a', workspace }, signal),
      );
      assert.equal(snapshot.directories[0].path, created.directory);
      await assert.rejects(
        worker.request({ operation: 'createDirectory', id: 'a', workspace, input }, signal),
        /DIRECTORY_EXISTS/,
      );
    } finally {
      await worker.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  'packaged Worker persists per-workspace paths and rejects traversal and junction escapes',
  { timeout: 20_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'devdoc-worker-'));
    const { service, children } = processService();
    const signal = AbortSignal.timeout(15_000);
    const workspace = join(temp, 'a');
    const other = join(temp, 'b');
    await mkdir(join(workspace, 'notes/alice/2026-12-14-design'), { recursive: true });
    await mkdir(join(other, 'docs/guide'), { recursive: true });
    const db = join(temp, 'state.sqlite3');
    let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
    try {
      worker = await startWorker(service, packageRoot, db);
      const initial = parseSnapshot(
        await worker.request({ operation: 'inspect', id: 'a', workspace }, signal),
      );
      assert.equal(initial.projectPath, 'docs');
      assert.equal(initial.exists, false);
      const saved = parseSnapshot(
        await worker.request(
          { operation: 'setProjectPath', id: 'a', workspace, projectPath: 'notes' },
          signal,
        ),
      );
      assert.deepEqual(saved.directories, [
        { name: '2026-12-14-design', path: 'alice/2026-12-14-design' },
      ]);
      await assert.rejects(
        worker.request(
          { operation: 'setProjectPath', id: 'a', workspace, projectPath: '../b' },
          signal,
        ),
        /INVALID_PATH/,
      );
      await assert.rejects(
        worker.request(
          { operation: 'resolveDirectory', id: 'a', workspace, directory: '../../b' },
          signal,
        ),
        /INVALID_PATH/,
      );
      await assert.rejects(
        worker.request({ operation: 'inspect', id: 'a', workspace, extra: true }, signal),
        /INVALID_INPUT/,
      );
      await worker.close();
      assert.notEqual(children[0].exitCode, null);
      worker = await startWorker(service, packageRoot, db);
      assert.equal(
        parseSnapshot(await worker.request({ operation: 'inspect', id: 'a', workspace }, signal))
          .projectPath,
        'notes',
      );
      assert.equal(
        parseSnapshot(
          await worker.request({ operation: 'inspect', id: 'b', workspace: other }, signal),
        ).projectPath,
        'docs',
      );
      assert.equal(
        parseSnapshot(
          await worker.request({ operation: 'inspect', id: 'a', workspace: other }, signal),
        ).projectPath,
        'docs',
      );
      const resolved = await worker.request(
        { operation: 'resolveDirectory', id: 'a', workspace, directory: saved.directories[0].path },
        signal,
      );
      assert.match(JSON.stringify(resolved), /2026-12-14-design/);
      await symlink(
        other,
        join(workspace, 'escape'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await assert.rejects(
        worker.request(
          { operation: 'setProjectPath', id: 'a', workspace, projectPath: 'escape' },
          signal,
        ),
        /PATH_OUTSIDE_WORKSPACE/,
      );
      assert.equal(
        parseSnapshot(await worker.request({ operation: 'inspect', id: 'a', workspace }, signal))
          .projectPath,
        'notes',
      );
    } finally {
      await worker?.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  'private framed handshake, Worker authentication and stdin EOF shutdown',
  { timeout: 15_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'devdoc-ipc-'));
    const binary = join(
      packageRoot,
      'native',
      `${process.platform}-${process.arch}`,
      `dev-doc-worker${process.platform === 'win32' ? '.exe' : ''}`,
    );
    const child = spawn(binary, [], { stdio: 'pipe', windowsHide: true });
    const exited = once(child, 'close');
    child.stderr.resume();
    try {
      const ready = new Promise<{ port: number }>((resolve, reject) => {
        let bytes = Buffer.alloc(0);
        child.stdout.on('data', (chunk: Buffer) => {
          bytes = Buffer.concat([bytes, chunk]);
          if (bytes.length < 4 || bytes.length < bytes.readUInt32BE() + 4) {
            return;
          }
          try {
            resolve(JSON.parse(bytes.subarray(4).toString()));
          } catch (error) {
            reject(error);
          }
        });
        child.once('error', reject);
      });
      child.stdin.write(
        frame({
          type: 'start',
          version: PROTOCOL_VERSION,
          openVikingWorker: defaults.openVikingWorker,
          instance: 'a'.repeat(32),
          secret: 'b'.repeat(64),
          database: join(temp, 'data.sqlite3'),
        }),
      );
      const { port } = await ready;
      const endpoint = `http://127.0.0.1:${port}/internal/v1/ready`;
      assert.equal((await fetch(endpoint, { signal: AbortSignal.timeout(2000) })).status, 401);
      assert.equal(
        (
          await fetch(endpoint, {
            headers: { Authorization: `Bearer ${'b'.repeat(64)}` },
            signal: AbortSignal.timeout(2000),
          })
        ).status,
        200,
      );
      child.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    } finally {
      child.kill();
      await exited;
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test('browser commands never accept absolute workspace authority or unknown fields', () => {
  assert.throws(() =>
    parseCommand({ operation: 'inspect', workspaceId: 'a', workspace: 'C:/secret' }),
  );
  assert.throws(() => parseCommand({ operation: 'catalog', sessionId: 42 }));
  assert.throws(() =>
    parseSnapshot({
      kind: 'snapshot',
      projectPath: 'docs',
      exists: true,
      directories: [
        { name: 'x', path: 'x' },
        { name: 'x', path: 'x' },
      ],
    }),
  );
});

test('Worker connection failures retain the cause locally and expose a distinct public code', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'devdoc-transport-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const worker = await startWorker(
    processService().service,
    packageRoot,
    join(temp, 'state.sqlite3'),
  );
  const refused = new TypeError('private network details');
  try {
    t.mock.method(globalThis, 'fetch', async () => {
      throw refused;
    });
    await assert.rejects(worker.agentJobs({}, new AbortController().signal), (cause: unknown) => {
      assert.ok(cause instanceof AppError);
      assert.equal(cause.code, 'WORKER_UNAVAILABLE');
      assert.equal(cause.status, 502);
      assert.equal(cause.cause, refused);
      assert.doesNotMatch(JSON.stringify(cause), /private network details/);
      return true;
    });
  } finally {
    await worker.close();
  }
});

test('file commands and replies follow the shared Rust and TS contract', async () => {
  const samples = JSON.parse(await readFile('tests/fixtures/files-contract.json', 'utf8'));
  assert.equal(
    storedPart(samples.requirementStored, samples.putRequirement.part, 'guide-需求文档.md'),
    '评论.md',
  );
  assert.throws(() => parseCommand(samples.putRequirement));
  const { change, ...ruleIdentity } = samples.rules;
  assert.deepEqual(parseCommand({ ...ruleIdentity, ...change }), { ...ruleIdentity, ...change });
  assert.throws(() => parseCommand(samples.rules));
  const { kind: ruleKind, ...ruleSelection } = samples.selection;
  assert.equal(ruleKind, 'applicableRules');
  assert.deepEqual(parseSelection(samples.selection), ruleSelection);
  assert.throws(() => parseSelection({ ...samples.selection, verification: undefined }));
  assert.throws(() => parseSelection({ ...samples.selection, verification: 'verified' }));
  assert.throws(() => parseSelection({ ...samples.selection, pending: null }));
  assert.throws(() =>
    parseSelection({
      ...samples.selection,
      pending: { ...samples.selection.pending, body: 'injected' },
    }),
  );
  assert.throws(() => parseCommand({ ...ruleIdentity, action: 'declaration' }));
  assert.throws(() => parseSelection({ ...samples.selection, agents: true }));
  const { projectLookup } = JSON.parse(
    await readFile('tests/fixtures/openviking-contract.json', 'utf8'),
  );
  assert.deepEqual(parseProject(projectLookup), projectLookup);
  for (const extra of [
    { scopes: ['projects/devdoc', 'projects/other'] },
    { required: ['RUST-001'] },
    { conditional: [] },
    { scenes: [{ ids: ['RUST-001'], when: '  ' }] },
    { scenes: [{ ids: ['DEV-001'], when: 'Outside' }] },
    { readAlso: { 'DEV-001': ['DEV-001'] } },
    { raw: 'private' },
    { id: '../devdoc' },
  ])
    assert.throws(() => parseProject({ ...projectLookup, ...extra }));
  for (const extra of [
    { body: 'test' },
    { codes: ['RUST-TYPE-004'], invalid: true },
    { codes: ['bad'] },
    { codes: ['RUST-001', 'RUST-001'] },
  ]) {
    assert.throws(() => parseCommand({ ...ruleIdentity, action: 'add', ...extra }));
  }
  const {
    workspaceId,
    serial,
    branch,
    directory,
    expectedProjectPath,
    expectedRevision,
    body,
    comments,
    attachments,
    raw,
  } = samples.replaceRequirement;
  const target = { workspaceId, serial, branch, directory, expectedProjectPath };
  const documents = { body, comments, attachments, raw };
  assert.deepEqual(
    { ...replacementCommand(target, expectedRevision, documents), workspaceId },
    samples.replaceRequirement,
  );
  assert.throws(() => parseCommand(samples.replaceRequirement));
  const update = { ...target, operation: 'updateRequirement', expectedRevision };
  assert.deepEqual(parseCommand(update), update);
  assert.throws(() => parseCommand({ ...update, expectedRevision: 'short' }));
  assert.throws(() => parseCommand({ ...update, body: 'injected' }));
  assert.equal(parseCommand(samples.putImage).operation, 'putImage');
  assert.equal(parseCommand(samples.readImage).operation, 'readImage');
  assert.equal(parseImageStored(samples.imageStored).source, samples.imageStored.source);
  assert.equal(parseImage(samples.image).base64, samples.image.base64);
  assert.equal(parseCommand(samples.change).operation, 'changeEntry');
  assert.throws(() => parseCommand({ ...samples.change, change: { action: 'deleteFile' } }));
  assert.throws(() =>
    parseCommand({ ...samples.change, change: { action: 'deleteFolder', recursive: true } }),
  );
  assert.equal(parseFiles(samples.files).files[1].folder, true);
  assert.deepEqual(verifyEntryChange(samples.receipt, 'nested/design.md'), samples.receipt);
  assert.throws(() => verifyEntryChange(samples.receipt, 'other.md'));
  assert.throws(() => verifyEntryChange({ ...samples.receipt, scope: '*' }, 'nested/design.md'));
  assert.equal(parseCommand(samples.list).operation, 'listFiles');
  assert.equal(parseCommand(samples.read).operation, 'readFile');
  assert.equal(parseCommand(samples.write).operation, 'writeFile');
  assert.deepEqual(parseCommand(samples.createWriting), samples.createWriting);
  assert.deepEqual(parseCommand(samples.saveWriting), samples.saveWriting);
  assert.equal(parseFiles(samples.files).files[0].path, 'nested/design.md');
  assert.equal(parseFile(samples.empty).text, '');
  assert.equal(parseFile(samples.text).text, samples.text.text);
  for (const invalid of samples.invalid) {
    assert.throws(() => parseCommand(invalid));
  }
  assert.throws(() =>
    parseFiles({ kind: 'files', files: [{ path: 'x', size: -1, modified: null }] }),
  );
  assert.throws(() =>
    parseFiles({ kind: 'files', files: [...samples.files.files, ...samples.files.files] }),
  );
  assert.throws(() => parseFile({ kind: 'file', text: 'x'.repeat(256 * 1024 + 1) }));
});

test('editable file formats use the shared Rust save samples', async () => {
  const samples = JSON.parse(await readFile('tests/fixtures/file-formats.json', 'utf8'));
  for (const sample of samples.editable)
    assert.equal(fileFormat(sample.path).editable, true, sample.path);
  for (const path of samples.readonly) assert.equal(fileFormat(path).editable, false, path);
  assert.equal(fileFormat('a.YML').language, 'yaml');
  assert.equal(fileFormat('a.SQL').language, 'sql');
});

test('OpenViking shared samples validate boundaries and preserve secrets only internally', () => {
  assert.deepEqual(parseCommand({ operation: 'readStandards' }), { operation: 'readStandards' });
  assert.throws(() =>
    parseCommand({ operation: 'readStandards', uri: 'viking://resources/private' }),
  );
  for (const command of ovSamples.resolverCommands) assert.throws(() => parseCommand(command));
  const sample = ovSamples.standards;
  assert.deepEqual(parseStandards(sample), sample);
  assert.throws(() =>
    parseStandards({ ...sample, locations: { 'rust/async.md': ['viking://resources/private'] } }),
  );
  for (const file of [
    { path: '../secret.md' },
    { path: '/secret.md' },
    { text: '  ' },
    { apiKey: 'secret' },
  ]) {
    assert.throws(() => parseStandards({ ...sample, files: [{ ...sample.files[0], ...file }] }));
  }
  assert.throws(() => parseStandards({ ...sample, files: [...sample.files, ...sample.files] }));
  const config = parseOpenVikingDraft(ovSamples.connection);
  assert.equal(config.baseUrl, 'http://127.0.0.1:1933');
  assert.deepEqual(parseOpenVikingCheck(ovSamples.check), ovSamples.check);
  assert.deepEqual(parseImportStatus(ovSamples.empty), ovSamples.empty);
  assert.deepEqual(parseImportStatus(ovSamples.absent), ovSamples.absent);
  assert.deepEqual(parseImportStatus(ovSamples.receipt), ovSamples.receipt);
  assert.throws(() =>
    parseImportStatus({
      ...ovSamples.receipt,
      record: { ...ovSamples.receipt.record, state: 'uploaded-but-not-indexed' },
    }),
  );
  for (const field of ovSamples.invalidConnectionFields) {
    assert.throws(() => parseOpenVikingDraft({ ...config, [field]: 'injected' }));
  }
  for (const apiKey of ['bad\rkey', 'bad\nkey']) {
    assert.throws(() => parseOpenVikingDraft({ ...config, apiKey }));
  }
  const previous = mergeOpenViking({ ...config, authMode: 'apiKey', apiKey: 'normal-key' });
  assert.equal(
    mergeOpenViking({ ...config, authMode: 'apiKey', apiKey: '' }, previous).apiKey,
    'normal-key',
  );
  assert.throws(() =>
    mergeOpenViking({ ...config, authMode: 'apiKey', clearApiKey: true }, previous),
  );
  assert.equal(mergeOpenViking({ ...config, clearApiKey: true }, previous).apiKey, '');
  for (const baseUrl of [
    'https://user:password@example.com',
    'ftp://example.com',
    'http://example.com/?key=secret',
  ]) {
    assert.throws(() => parseOpenVikingDraft({ ...config, baseUrl }));
  }
  assert.throws(() =>
    parseCommand({
      operation: 'importOpenViking',
      workspaceId: 'a',
      directory: 'guide',
      path: 'design.md',
      expectedProjectPath: 'docs',
      expectedText: '',
      workspace: 'C:/injected',
    }),
  );
});

test('OpenViking rejects coercible enum arrays before choosing an authentication or model mode', () => {
  const { connection, management, invalidEnums } = ovSamples;
  assert.throws(() => parseOpenVikingDraft({ ...connection, authMode: invalidEnums.authMode }));
  assert.throws(() => parseManagement({ ...management, mode: invalidEnums.mode }));
  assert.throws(() =>
    parseManagement({ ...management, vlm: { ...management.vlm, source: invalidEnums.source } }),
  );
});

test('managed OpenViking settings normalize local targets and preserve model keys explicitly', () => {
  assert.deepEqual(parseRuntime(ovSamples.runtime), ovSamples.runtime);
  assert.deepEqual(parseDoctor(ovSamples.doctor), ovSamples.doctor);
  const management = parseManagement(ovSamples.management);
  const secret = mergeManagement({
    ...management,
    embeddingApiKey: 'embed-key',
    vlmApiKey: 'vision-key',
  });
  const retained = mergeManagement({ ...management, embeddingApiKey: '', vlmApiKey: '' }, secret);
  assert.equal(retained.embeddingApiKey, 'embed-key');
  assert.equal(retained.vlmApiKey, 'vision-key');
  const moved = mergeManagement(
    {
      ...management,
      embedding: { ...management.embedding, apiBase: 'https://new.invalid' },
      vlm: { ...management.vlm, apiBase: 'https://new.invalid' },
    },
    secret,
  );
  assert.equal(moved.embeddingApiKey, '');
  assert.equal(moved.vlmApiKey, '');
  assert.equal(
    mergeManagement({ ...management, clearEmbeddingApiKey: true }, secret).embeddingApiKey,
    '',
  );
  for (const port of [0, 65536, 1.5]) assert.throws(() => parseManagement({ ...management, port }));
  assert.throws(() =>
    parseManagement({ ...management, embedding: { ...management.embedding, dimension: 0 } }),
  );
  assert.throws(() => parseManagement({ ...management, vlmApiKey: 'bad\nkey' }));
  const parsed = parseOpenVikingDraft({
    ...ovSamples.connection,
    management: { ...management, port: 1934 },
    baseUrl: 'http://remote.invalid',
    authMode: 'apiKey',
  });
  assert.equal(parsed.baseUrl, 'http://127.0.0.1:1934');
  assert.equal(parsed.authMode, 'identity');
});

test('OpenViking removal shares the selection contract and rejects injected deletion scope', () => {
  assert.deepEqual(parseCommand(ovSamples.removal), ovSamples.removal);
  for (const extra of ['recursive', 'targetUri', 'account', 'workspace']) {
    assert.throws(() => parseCommand({ ...ovSamples.removal, [extra]: 'injected' }));
  }
  assert.throws(() => parseCommand({ ...ovSamples.removal, expectedUri: '' }));
  assert.throws(() => parseCommand({ ...ovSamples.removal, expectedRevision: undefined }));
  assert.throws(() => parseImportSnapshot(ovSamples.receipt));
  const revision = ovSamples.removal.expectedRevision;
  assert.equal(parseImportSnapshot({ ...ovSamples.receipt, revision }).remote.revision, revision);
  assert.throws(() =>
    parseImportStatus({ ...ovSamples.receipt, remote: { uri: 'target', exists: 'yes' } }),
  );
  assert.throws(() =>
    parseImportStatus({
      ...ovSamples.receipt,
      remote: { ...ovSamples.receipt.remote, apiKey: 'secret' },
    }),
  );
});

test('file manager selection is confined to the exact inspected document directory', async () => {
  const { resolveRevealTarget } = await import('../src/host/open-directory');
  const { writeFile, realpath } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'devdoc-reveal-')));
  const docs = join(root, 'docs');
  const entry = { expectedRoot: docs, path: '子目录/hello world.txt', folder: false };
  const command = {
    operation: 'openDirectory',
    workspaceId: 'a',
    directory: 'guide',
    entry: { path: entry.path, expectedProjectPath: 'docs' },
  };
  try {
    await mkdir(join(docs, '子目录'), { recursive: true });
    await writeFile(join(docs, entry.path), 'test');
    assert.deepEqual(parseCommand(command), command);
    assert.equal(await resolveRevealTarget(docs, entry), join(docs, entry.path));
    assert.equal(
      await resolveRevealTarget(docs, { ...entry, path: '子目录', folder: true }),
      join(docs, '子目录'),
    );
    await assert.rejects(
      resolveRevealTarget(docs, { ...entry, expectedRoot: root }),
      /GIT_CHANGED/,
    );
    await assert.rejects(resolveRevealTarget(docs, { ...entry, folder: true }), /FILE_CHANGED/);
    for (const path of ['../a', 'C:/escape', 'x\\y', 'a//b', '/etc']) {
      assert.throws(() => parseCommand({ ...command, entry: { ...command.entry, path } }));
      await assert.rejects(resolveRevealTarget(docs, { ...entry, path }), /PATH_OUTSIDE_WORKSPACE/);
    }
    await symlink(
      join(docs, '子目录'),
      join(docs, 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await assert.rejects(
      resolveRevealTarget(docs, { ...entry, path: 'alias/hello world.txt' }),
      /PATH_OUTSIDE_WORKSPACE/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('only trusted Yunxiao web links are available on saved bindings', () => {
  const saved = (url: string) =>
    importedRequirement(
      JSON.stringify({ workitem: { id: 'abc', subject: 'test', serialNumber: 'DEMO-1', url } }),
    );
  const url = 'https://devops.aliyun.com/workitem/abc';
  assert.equal(saved(url)?.link, url);
  assert.equal(saved('https://devops.aliyun.com.example.org/workitem/abc')?.link, undefined);
  assert.equal(saved('javascript:open()')?.link, undefined);
});
