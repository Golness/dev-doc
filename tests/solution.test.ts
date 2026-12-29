import { designSections, nestSectionBody } from '../src/host/taskPlanning';
import { planRules } from '../src/host/rulePlan';
import { proofGroup } from '../src/shared/ruleEvidence';
import { checkGroups, parseEdits, stepFiles } from '../src/host/codingEdits';
import { parseRuleDisplay, parseSelection } from '../src/shared/applicableRules';
import {
  parseBatchHistory,
  parseDelivery,
  parseDeliveryState,
  parseDeliveryCommand,
} from '../src/shared/delivery';
import { parseSummary } from '../src/shared/overview';
import { createHash } from 'node:crypto';
import {
  parseReport,
  parseReview,
  parseReviewPreview,
  parseReviewRequest,
  isOpen,
} from '../src/shared/codeReview';
import { parseCodingCommand, parseCodingState, parsePreview } from '../src/shared/coding';
import { parsePlanState, parsePlanCommand, parsePlanPage } from '../src/shared/taskPlan';
import { taskGraph } from '../src/shared/taskGraph';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture } from './support/solution';
import { diagnose } from './support/trace';
import { parseTraceCase } from '../src/shared/trace';
import { parseFile } from '../src/shared/files';
import { parseCommand } from '../src/shared/workspace';
import { workerTest } from './support/agentWorker';
import { parseBaseline, parseSolutionCommand, parseSolutionPage } from '../src/shared/solution';
import { parseJob } from '../src/shared/agentJobs';
import { AppError } from '../src/shared/errors';
import { runErrors } from '../src/shared/errors/agent';

const revision = 'a'.repeat(64);
const standards = {
  project: {
    status: 'ready',
    id: 'devdoc',
    version: revision,
    scopes: ['projects/devdoc'],
    required: [],
    eligible: [],
    scenes: [],
    readAlso: {},
  },
  revision,
  locations: {
    'projects/devdoc/test.md': [
      'viking://resources/development-standards/current/projects/devdoc/test.md',
    ],
  },
  files: [
    { path: 'RULES.md', text: '| [DEV-DOC-001](projects/devdoc/test.md#id) | Delivery |' },
    { path: 'projects/devdoc/test.md', text: '## DEV-DOC-001 Delivery\nRead the approved file.' },
  ],
  catalog: { known: ['DEV-DOC-001'], active: ['DEV-DOC-001'], invalid: [], complete: true },
};
test('coding reserves other tasks’ paths without widening the approved grant', () => {
  const files = { first: 'base', second: 'base', shared: 'base', extra: null };
  const bindings = [
    { id: 'one', paths: ['first', 'shared', 'outside'] },
    { id: 'two', paths: ['second', 'shared'] },
  ];
  const first = stepFiles(files, bindings, 'one');
  assert.deepEqual(first, { first: 'base', shared: 'base', extra: null });
  const second = stepFiles(files, bindings, 'two');
  assert.deepEqual(second, { second: 'base', shared: 'base', extra: null });
  const edit = JSON.stringify({
    summary: 'update',
    groups: [],
    edits: [{ path: 'second', start: 1, end: 1, text: 'ok' }],
  });
  assert.throws(() => parseEdits(edit, first), /CODING_SCOPE/);
  assert.equal(parseEdits(edit, second).edits.length, 1);
  assert.throws(
    () => parseEdits('{"summary":"empty","edits":[],"groups":[]}', second),
    /CODING_MISSING/,
  );
});

test('shared delivery protocol validates state, scope and explicit grants', async () => {
  const sample = JSON.parse(await readFile('tests/fixtures/rule-file-contract.json', 'utf8'));
  const selection = parseSelection(sample.reply);
  const basis = {
    revision: selection.revision,
    entries: [],
    project: null,
    origin: null,
    problem: null,
    run: false,
    rows: [],
  };
  const display = sample.displayReply;
  const restored = parseRuleDisplay(display, basis, display.display.library);
  assert.deepEqual(restored?.evidence, display.display.evidence);
  assert.deepEqual(restored?.basis.rows, display.display.rows);
  assert.throws(() => parseSelection({ ...sample.reply, display: display.display }));
  assert.throws(() => parseRuleDisplay(display, basis, 'a'.repeat(64)));
  display.display.evidence[0].body = 'rule text';
  assert.throws(() => parseRuleDisplay(display, basis, display.display.library));
  assert.deepEqual(selection.excluded, sample.request.change.codes);
  assert.notEqual(selection.revision, sample.request.change.revision);
  assert.deepEqual(selection.selected, []);
  const fixture = JSON.parse(await readFile('tests/fixtures/delivery-contract.json', 'utf8'));
  const { location } = fixture.request.command;
  const target = {
    workspaceId: location.id,
    directory: location.directory,
    path: location.path,
    expectedProjectPath: location.project,
    operation: 'delivery',
  };
  assert.equal(parseDeliveryState(JSON.parse(fixture.response.data)).next, 'solution');
  assert.throws(() => parseDeliveryCommand({ ...target, action: 'inspect', grant: true }));
  const auto = {
    ...target,
    action: 'auto',
    stamp: 'a'.repeat(64),
    revision: 0,
    roots: ['./'],
    approved: true,
    backend: 'codex',
  };
  assert.deepEqual(parseDeliveryCommand({ ...auto, through: 'repair' }), {
    ...auto,
    through: 'repair',
  });
  for (const through of ['publish', 'test', '', null])
    assert.throws(() => parseDeliveryCommand({ ...auto, through }));
  assert.throws(() => parseCommand({ ...target, operation: 'coding', action: 'authorized' }));
  assert.throws(() => parseReviewRequest({ action: 'authorized' }));
  assert.throws(() =>
    parseDeliveryCommand({
      ...target,
      action: 'auto',
      stamp: 'a'.repeat(64),
      revision: 0,
      roots: ['./'],
      approved: false,
      backend: 'codex',
    }),
  );
});
test('shared solution baseline, private source operations and explicit approval', async () => {
  const data = JSON.parse(await readFile('tests/fixtures/solution-contract.json', 'utf8'));
  const fixture = JSON.parse(await readFile('tests/fixtures/trace-contract.json', 'utf8'));
  assert.throws(() => parseCommand(fixture.request));
  assert.deepEqual(parseFile(fixture.reply), fixture.reply);
  const source = fixture.caseRequest.command;
  assert.deepEqual(parseTraceCase(fixture.caseReply, source.directory), fixture.caseReply);
  assert.throws(() =>
    parseTraceCase({ ...fixture.caseReply, environment: 'prod' }, source.directory),
  );
  const cmd = {
    operation: 'traceCase',
    workspaceId: source.id,
    expectedProjectPath: source.project,
    directory: source.directory,
    action: 'inspect',
  };
  assert.deepEqual(parseCommand(cmd), cmd);
  for (const change of [
    { workspace: source.workspace },
    { action: 'activate' },
    { directory: 'docs/a' },
    { source: 'a.java' },
  ])
    assert.throws(() => parseCommand({ ...cmd, ...change }));
  assert.equal(parseBaseline(data.reply).version, revision);
  assert.deepEqual(parseBaseline(data.reply).roots, ['./']);
  assert.throws(() => parseSolutionCommand(data.request));
  assert.throws(() =>
    parseSolutionCommand({ ...data.request, action: 'generate', approved: false }),
  );
});
for (const [trace, delegated] of [
  [false, false],
  [true, false],
  [true, true],
])
  test(
    (delegated ? 'authorized progression' : trace ? 'trace' : 'feature') +
      ' read project worktree sources, validate actual evidence and guard adoption',
    { timeout: 420_000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'design-worker-'));
      t.after(() => rm(root, { force: true, recursive: true }));
      const normal = 'author/2026-12-24-Example';
      const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
      git('init', '-q', '-b', trace ? 'main' : 'feature/' + normal);
      await mkdir(join(root, 'docs', normal), { recursive: true });
      await mkdir(join(root, 'src'));

      await writeFile(join(root, 'AGENTS.md'), 'standards-project: devdoc\n');
      const java = join(root, 'src/Example.java');
      await writeFile(java, 'class Example {}');
      git('add', 'src');
      git('-c', 'user.email=devdoc@example.com', '-c', 'user.name=author', 'commit', '-qm', 'base');
      await writeFile(java, 'Private working change');
      await workerTest(async (native, profile) => {
        const source = trace
          ? await diagnose(native, root, profile, git('rev-parse', 'HEAD').toString().trim())
          : undefined;
        const directory = source?.directory ?? normal;
        const path = source?.path ?? 'Example-需求文档.md';
        const title = path.replace('-需求文档.md', '');
        const documents = source?.documents ?? join(root, 'docs', directory);
        const file = join(documents, path);
        if (!trace) {
          await writeFile(file, 'Original need');
          const head = git('rev-parse', 'HEAD').toString().trim();
          const inspect = (action: object) =>
            native.request(
              {
                operation: 'solution',
                workspace: root,
                id: 'w',
                directory,
                path,
                expectedProjectPath: 'docs',
                action: { head, roots: ['./'], ...action },
              },
              AbortSignal.timeout(10000),
            );
          const sourceAt = (source: string) => inspect({ kind: 'source', source });
          await writeFile(join(root, '.gitignore'), 'ignored.ts\n');
          await writeFile(join(root, 'ignored.ts'), 'ignored');
          await writeFile(join(root, 'secret.ts'), 'secret');
          await writeFile(join(root, 'staged.ts'), 'staged');
          await writeFile(join(root, 'removed.ts'), 'removed');
          git('add', 'staged.ts', 'removed.ts');
          await rm(join(root, 'removed.ts'));
          await mkdir(join(root, 'new'));
          await writeFile(join(root, 'new/local.ts'), 'untracked');
          assert.deepEqual(await inspect({ kind: 'files' }), {
            kind: 'solutionFiles',
            paths: ['new/local.ts', 'src/Example.java', 'staged.ts'],
          });
          assert.deepEqual(await sourceAt('new/local.ts'), {
            kind: 'solutionSource',
            text: 'untracked',
          });
          assert.deepEqual(await sourceAt('staged.ts'), { kind: 'solutionSource', text: 'staged' });
          await writeFile(join(root, 'staged.ts'), 'unstaged');
          assert.deepEqual(await sourceAt('staged.ts'), {
            kind: 'solutionSource',
            text: 'unstaged',
          });
          for (const bad of [
            '../file.ts',
            'ignored.ts',
            'secret.ts',
            'removed.ts',
            'src/example.java',
          ])
            await assert.rejects(sourceAt(bad));
          await assert.rejects(inspect({ kind: 'files', head: '0'.repeat(40) }));
          await assert.rejects(inspect({ kind: 'files', roots: ['./', 'src'] }));
          git('restore', '--staged', '--', 'staged.ts', 'removed.ts');
          await rm(join(root, 'staged.ts'));
          await rm(join(root, 'new/local.ts'));
        }
        const ruleFile = join(documents, title + '-适用规范.md');
        const rulePath = 'docs/' + directory + '/' + title + '-适用规范.md';
        const scope = createHash('sha256')
          .update(JSON.stringify(['owner', 'w', root]))
          .digest('hex');
        const overview = async () => {
          const body = await native.agentJobs(
            {
              scope,
              command: { op: 'overview', id: 'w', workspace: root, project: 'docs', after: 0 },
            },
            AbortSignal.timeout(5000),
          );
          const rows = parseSummary(body, 0).rows;
          if (trace) assert.equal(rows.length, 2);
          else assert.ok(rows.length <= 1);
          return rows.filter((row) => row.directory === directory)[0];
        };
        let bad = !delegated;
        let splitting = false;
        let coding = 0;
        let onFirstCheckpoint: (() => Promise<void>) | undefined;
        let onRepair: (() => Promise<void>) | undefined;
        let libraryRevision = revision;
        let rounds = 0;
        let taskIds: string[] = [];
        const anchor = (task: string) => ({
          task,
          path: 'src/Example.java',
          side: 'after',
          line: 1,
        });
        const wireReview = JSON.parse(
          await readFile('tests/fixtures/review-contract.json', 'utf8'),
        );
        assert.equal(
          parseReviewRequest(JSON.parse(wireReview.command.change).request).action,
          'view',
        );
        await assert.rejects(native.agentJobs(wireReview, AbortSignal.timeout(5000)));
        const codingWire = JSON.parse(
          await readFile('tests/fixtures/coding-contract.json', 'utf8'),
        );
        assert.equal(
          parseCodingState(await native.agentJobs(codingWire, AbortSignal.timeout(5000)), true),
          null,
        );
        const wire = JSON.parse(await readFile('tests/fixtures/task-plan-contract.json', 'utf8'));
        assert.equal(
          parsePlanState(await native.agentJobs(wire, AbortSignal.timeout(5000)), true).record,
          null,
        );
        const { supervisor, send, delivery, advance } = fixture(
          native,
          root,
          async ({ operation }) => {
            if (operation === 'standardsRevision') return libraryRevision;
            if (operation === 'findStandards') return { revision: libraryRevision, hits: [] };
            return {
              ...standards,
              revision: libraryRevision,
              project: { ...standards.project, required: delegated ? ['DEV-DOC-001'] : [] },
            };
          },
          ['docs/' + directory + '/' + path, 'docs/' + directory + '/' + title + '-技术方案.md'],
          async (session, prompt) => {
            assert.doesNotMatch(prompt, /Original need|class Example|Read the approved file/);
            assert.ok(prompt.includes(rulePath));
            assert.match(
              prompt,
              /"viking:\/\/resources\/development-standards\/source-map\.json"\]/,
            );
            if (prompt.includes('devdoc-review/')) {
              assert.doesNotMatch(prompt, /int first|Manual|Fix the second/);
              const repair = prompt.includes('repair.json');
              if (!repair) ++rounds;
              const paths = [
                'docs/' + directory + '/' + path,
                rulePath,
                'docs/' + directory + '/' + title + '-技术方案.md',
                'viking://resources/development-standards/source-map.json',
                ...(repair
                  ? ['devdoc-review/repair.json']
                  : [
                      'devdoc-review/manifest.json',
                      'devdoc-review/1-before-1.txt',
                      'devdoc-review/1-after-1.txt',
                      ...(delegated || rounds === 1 ? [] : ['devdoc-review/2-after-1.txt']),
                    ]),
              ];
              const docs = await session.invoke('devdoc_read', { paths });
              assert.match(docs, repair ? /"stage":"coding"/ : /"stage":"review"/);
              if (delegated || repair || /"role":[12],"expected"/.test(docs))
                assert.match(docs, /Read the approved file/);
              else assert.doesNotMatch(docs, /Read the approved file/);
              await session.invoke('devdoc_files', { terms: ['Example'] });
              const current = await session.invoke('devdoc_source', { files: ['F1'] });
              const role = Number(docs.match(/"role":([1-5]),"expected"/)?.[1] ?? 0);
              if (repair) {
                await onRepair?.();
                assert.match(docs, /Fix the second/);
                return JSON.stringify({
                  summary: 'Corrected',
                  groups: [
                    {
                      codes: ['DEV-DOC-001'],
                      path: 'src/Example.java',
                      line: 1,
                      kind: 'applied',
                      detail: 'Changed declaration',
                    },
                  ],
                  edits: [
                    {
                      path: 'src/Example.java',
                      start: 1,
                      end: 1,
                      text: 'class Example { int first, corrected; }',
                    },
                  ],
                });
              }
              const repaired = current.includes('corrected');
              return JSON.stringify({
                summary: 'Impact',
                role,
                covered: (!delegated && rounds === 4) || role === 4 ? [] : [1, 2],
                exceptions: [],
                checks:
                  role !== 2
                    ? []
                    : taskIds.map((id) => ({ anchor: anchor(id), detail: 'Acceptance evidence' })),
                findings:
                  repaired || role !== 2
                    ? []
                    : [{ level: 'block', message: 'Fix the second', anchor: anchor(taskIds[1]) }],
                followup:
                  repaired && role === 2
                    ? (delegated ? [1] : [1, 2]).map((issue) => ({
                        issue,
                        fixed: true,
                        detail: 'Corrected on line 1',
                      }))
                    : [],
              });
            }
            if (prompt.includes('devdoc-task/assignment.json')) {
              assert.doesNotMatch(prompt, /Original need|class Example|Manual/);
              const docs = await session.invoke('devdoc_read', {
                paths: [
                  'docs/' + directory + '/' + path,
                  rulePath,
                  'docs/' + directory + '/' + title + '-技术方案.md',
                  'devdoc-task/assignment.json',
                  'viking://resources/development-standards/source-map.json',
                ],
              });
              assert.match(docs, /"stage":"coding"/);
              assert.match(docs, /writable/);
              assert.match(docs, /Read the approved file/);
              await session.invoke('devdoc_files', { terms: ['Example'] });
              const src = await session.invoke('devdoc_source', { files: ['F1'] });
              ++coding;
              if (coding === 1) await onFirstCheckpoint?.();
              assert.match(src, coding === 1 ? /class Example \{\}/ : /int first/);
              return JSON.stringify({
                summary: 'Implementation ' + coding,
                groups: [
                  {
                    codes: ['DEV-DOC-001'],
                    path: 'src/Example.java',
                    line: 1,
                    kind: 'applied',
                    detail: 'Changed declaration',
                  },
                ],
                edits: [
                  {
                    path: !delegated && coding === 2 ? 'src/Denied.java' : 'src/Example.java',
                    start: 1,
                    end: 1,
                    text:
                      coding === 1
                        ? 'class Example { int first; }'
                        : 'class Example { int first, second; }',
                  },
                  ...(coding === 3
                    ? [
                        {
                          path: 'src/ExampleTest.java',
                          start: 0,
                          end: 0,
                          text: 'class ExampleTest {}',
                        },
                      ]
                    : []),
                ],
              });
            }
            const paths = [
              'docs/' + directory + '/' + path,
              rulePath,
              ...(prompt.includes(title + '-技术方案.md')
                ? ['docs/' + directory + '/' + title + '-技术方案.md']
                : []),
              'viking://resources/development-standards/source-map.json',
            ];
            const docs = await session.invoke('devdoc_read', { paths });
            assert.match(docs, splitting ? /"stage":"coding"/ : /"stage":"design"/);
            assert.match(docs, /Original need/);
            assert.match(docs, /Read the approved file/);
            assert.match(docs, /- DEV-DOC-001/);
            assert.match(
              await session.invoke('devdoc_files', { terms: ['Example'] }),
              /F1 src\/Example/,
            );
            await assert.rejects(session.invoke('devdoc_source', { files: ['F1', 'F2'] }));
            const evidence = await session.invoke('devdoc_source', { files: ['F1'] });
            assert.ok(evidence.includes('E1 L1-1\n1 ' + (await readFile(java, 'utf8'))));
            if (splitting) {
              assert.doesNotMatch(prompt, /Revised|Ready\?/);
              assert.match(prompt, /dependsOn/);
              assert.match(prompt, /不另拆空改动任务/);
              return JSON.stringify({
                batch: [],
                suspects: [],
                points: [
                  { title: 'Change', lines: [1] },
                  { title: 'Read', lines: [1] },
                ],
                tasks: ['first', 'second'].map((id, i) => ({
                  id,
                  title: id,
                  goal: 'Change',
                  scope: 'API',
                  acceptance: 'Verify',
                  coordination: '',
                  points: [i + 1],
                  sections: [1],
                  sources: [1],
                  codes: ['DEV-DOC-001'],
                  dependsOn: i ? ['first'] : [],
                })),
              });
            }
            if (delegated) splitting = true;
            return JSON.stringify({
              sections: [
                { title: 'Design', body: 'x'.repeat(18000), lines: [1], sources: [bad ? 2 : 1] },
              ],
              questions: delegated ? [] : ['Ready?'],
            });
          },
        );
        try {
          const target = {
            operation: 'solution',
            workspaceId: 'w',
            directory,
            path,
            expectedProjectPath: 'docs',
          } as const;
          const page = async () => parseSolutionPage(await send({ ...target, action: 'inspect' }));
          let input = await page();
          assert.ok(input.baseline.matched);
          assert.ok(input.available);
          const flowTarget = { ...target, operation: 'delivery' };
          const flow = async () =>
            parseDelivery(await delivery({ ...flowTarget, action: 'inspect' }));
          const mutate = (p: Awaited<ReturnType<typeof flow>>, cmd: object) =>
            delivery({ ...flowTarget, stamp: p.stamp, revision: p.state.revision, ...cmd }).then(
              parseDelivery,
            );
          const currentFlow = await flow();
          assert.equal(currentFlow.state.revision, 0);
          if (!trace) assert.equal(await overview(), undefined);
          const taken = await mutate(currentFlow, { action: 'take' });
          const paused = await mutate(taken, { action: 'pause' });
          assert.equal((await overview()).reason, 'paused');
          await assert.rejects(mutate(taken, { action: 'step' }));
          assert.equal((await flow()).state.next, 'paused');
          const resumed = await mutate(paused, { action: 'resume' });
          await assert.rejects(
            mutate(resumed, {
              action: 'auto',
              approved: true,
              backend: input.backend,
              roots: ['../src'],
            }),
          );
          const grant = await mutate(resumed, {
            action: 'auto',
            approved: true,
            backend: input.backend,
            roots: ['./'],
          });
          assert.equal(grant.granted, true);
          if (!trace) {
            await writeFile(file, 'Changed while authorized');
            assert.equal((await flow()).granted, false);
            assert.ok((await flow()).state.impact.includes('demand'));
            await assert.rejects(mutate(grant, { action: 'take' }));
            await writeFile(file, 'Original need');
          }
          assert.equal((await mutate(await flow(), { action: 'step' })).state.automatic, false);
          const generate = async (version = input.baseline.version) => {
            const started = parseJob(
              await send({
                ...target,
                action: 'generate',
                approved: true,
                backend: input.backend,
                key: crypto.randomUUID(),
                version,
                roots: ['./'],
              }),
            );
            for (let i = 0; i < 100; i++) {
              await sleep(100);
              const v = await page();
              if (v.job?.id === started.id && v.job.terminal) return v;
            }
            return assert.fail('job never finished');
          };
          const rules = async (change: object) =>
            parseSelection(
              await native.request(
                {
                  operation: 'applicableRules',
                  workspace: root,
                  id: 'w',
                  directory,
                  path,
                  expectedProjectPath: 'docs',
                  change,
                },
                AbortSignal.timeout(10000),
              ),
            );
          const matchRules = async (codes = ['DEV-DOC-001']) => {
            const before = await rules({ action: 'read' });
            return rules({
              action: 'parse',
              revision: before.revision,
              codes,
              catalog: { ...standards.catalog, deferred: [] },
              fingerprint: createHash('sha256')
                .update(
                  JSON.stringify([
                    before.documentRevision,
                    standards.project.id,
                    standards.project.scopes,
                    revision,
                  ]),
                )
                .digest('hex'),
            });
          };
          const previous = await matchRules([]);
          assert.ok((await readFile(ruleFile, 'utf8')).includes('## 自动匹配'));
          assert.equal((await overview()).reason, 'matched');
          if (!trace) {
            await writeFile(file, 'External edit');
            assert.equal((await rules({ action: 'read' })).verification, 'stale');
            assert.equal((await flow()).ready, false);
            await writeFile(file, 'Original need');
          }
          const decision = await rules({
            action: 'parse',
            revision: previous.revision,
            codes: ['DEV-DOC-001'],
            catalog: { ...standards.catalog, deferred: [] },
            fingerprint: revision,
            pending: {
              token: '7'.repeat(64),
              library: '8'.repeat(64),
              document: previous.documentRevision,
              fingerprint: revision,
              add: ['DEV-DOC-001'],
              remove: [],
              review: [],
            },
          });
          assert.equal(decision.verification, 'pending');
          assert.deepEqual(decision.selected, []);
          assert.equal((await overview()).reason, 'pending');
          const waiting = await flow();
          assert.equal(waiting.pending, true);
          assert.equal(waiting.ready, false);
          const runPending = await mutate(waiting, {
            action: 'auto',
            approved: true,
            backend: input.backend,
            roots: ['./'],
          });
          assert.equal(runPending.state.next, 'rules');
          await advance(target, previous.revision);
          await advance(target, decision.revision);
          assert.equal((await page()).job, null);
          await mutate(await flow(), { action: 'step' });
          const receipt = await matchRules();
          assert.equal(receipt.verification, 'verified');
          input = await page();
          const automatic = await mutate(await flow(), {
            action: 'auto',
            ...(delegated ? { through: 'repair' } : {}),
            approved: true,
            backend: input.backend,
            roots: ['./'],
          });
          assert.equal(automatic.state.next, 'solution');
          await advance(target, null);
          await advance(target, 'c'.repeat(64));
          assert.equal((await page()).job, null);
          const hold = await mutate(automatic, { action: 'pause' });
          await advance(target, receipt.revision);
          assert.equal((await page()).job, null);
          if (delegated) await writeFile(java, 'class Example {}');
          await mutate(hold, { action: 'resume' });
          await advance(target, receipt.revision);
          if (delegated) {
            let adopted = await page();
            for (let i = 0; i < 100 && !adopted.design; i++) {
              await sleep(100);
              adopted = await page();
              const current = await flow();
              if (current.failed) assert.fail('automatic design failed ' + current.failed);
            }
            assert.match(adopted.design, /x{18000}/);
            assert.equal(adopted.candidate, null);
            assert.equal(automatic.state.events[0].action, 'allowRepair');
          } else {
            let invalid = await page();
            for (let i = 0; i < 100 && !invalid.job?.terminal; i++) {
              await sleep(100);
              invalid = await page();
            }
            assert.ok(invalid.job, (await flow()).failed ?? 'automatic dispatch missing');
            await advance(target, receipt.revision);
            assert.equal((await page()).job?.id, invalid.job.id);
            await mutate(await flow(), { action: 'step' });
            assert.equal(invalid.job?.error, runErrors.missingEvidence);
            assert.equal(invalid.candidate, null);
            bad = false;
            const retry = await mutate(await flow(), {
              action: 'auto',
              approved: true,
              backend: input.backend,
              roots: ['./'],
            });
            assert.equal(retry.state.next, 'solutionDecision');
            await advance(target, receipt.revision);
            let valid = await page();
            for (let i = 0; i < 100 && !valid.job?.terminal; i++) {
              await sleep(100);
              valid = await page();
            }
            assert.notEqual(valid.job?.id, invalid.job.id);
            assert.ok(valid.candidate, JSON.stringify(valid.job));
            await advance(target, receipt.revision);
            assert.equal((await page()).job?.id, valid.job?.id);
            await mutate(await flow(), { action: 'step' });
            assert.equal(valid.candidate.sections[0].body.length, 18000);
            assert.equal((await overview()).reason, 'candidate');
            assert.equal((await overview()).job, valid.job?.id);
            const evidence = { ...target, action: 'evidence', id: valid.job!.id } as const;
            assert.match(String(await send({ ...evidence, source: 1 })), /Private working change/);
            await writeFile(java, 'changed after reading');
            await assert.rejects(send({ ...evidence, source: 1 }));
            await writeFile(java, 'Private working change');
            await assert.rejects(send({ ...evidence, source: 2 }));
            const cmd = {
              ...target,
              action: 'adopt',
              id: valid.job!.id,
              sections: ['Revised'],
              answers: ['Yes'],
            } as const;
            if (!trace) {
              await writeFile(java, 'changed before adoption');
              await assert.rejects(
                send({ ...cmd, sections: [...cmd.sections], answers: [...cmd.answers] }),
                (e) => e instanceof AppError && e.code === runErrors.staleSolution,
              );
              await writeFile(java, 'Private working change');
              await writeFile(file, 'New need');
              await assert.rejects(
                send({ ...cmd, sections: [...cmd.sections], answers: [...cmd.answers] }),
                (e) => e instanceof AppError && e.code === runErrors.staleSolution,
              );
              await writeFile(file, 'Original need');
            }
            const document = trace ? '## Updated heading\n\nRevised' : '## Design\n\nRevised';
            const reviewed = { ...target, action: 'adopt', id: cmd.id, document, answers: ['Yes'] };
            assert.throws(() => parseSolutionCommand({ ...reviewed, sections: ['unexpected'] }));
            assert.throws(() => parseSolutionCommand({ ...reviewed, document: ' ' }));
            await send(parseSolutionCommand(reviewed));
            const saved = await page();
            assert.equal(saved.candidate, null);
            assert.ok(saved.design.includes(document));
            assert.equal(saved.design.includes('原方案生成依据'), trace);
            assert.match(saved.design, /Revised[\s\S]*src\/Example.java[\s\S]*Yes/);
            assert.equal((await flow()).ready, false);
          }
          if (!delegated) await matchRules();
          splitting = true;
          const planning = { ...target, operation: 'taskPlan' } as const;
          const inspect = async (history?: number) =>
            parsePlanPage(await send({ ...planning, action: 'inspect', history }));
          const initial = await inspect();
          if (delegated) {
            const deadline = Date.now() + 120000;
            while (Date.now() < deadline) {
              await sleep(100);
              const state = await inspect();
              if (state.state.record) taskIds = state.state.record.tasks.map((t) => t.id);
              const status = await flow();
              const active = status.state.runs[0];
              if (status.state.next === 'rules' && Date.now() > deadline - 100000)
                assert.fail('Standards did not verify after adoption');
              assert.equal(
                status.failed,
                null,
                JSON.stringify({
                  error: status.failed,
                  stage: status.state.next,
                  reason: status.state.reason,
                  rounds,
                  coding,
                }),
              );
              if (active?.status === 'failed' || status.state.reason === 'failed')
                assert.fail(
                  JSON.stringify({ reason: status.state.reason, active, rounds, coding }),
                );
              if (active?.version === 2 && active.review?.rounds === 5) {
                assert.equal(active.review.ready, true);
                assert.equal(status.state.release, null);
                assert.equal(coding, 2);
                assert.equal(rounds, 10);
                assert.equal(await readFile(java, 'utf8'), 'class Example {}');
                assert.equal(git('branch', '--list', 'hotfix/*').toString(), '');
                return;
              }
            }
            assert.fail(
              'Automation stopped ' +
                JSON.stringify({ rounds, coding, status: (await flow()).state }),
            );
          }
          assert.equal(initial.state.approved, true);
          const base = { ...planning, version: initial.baseline.version };
          assert.throws(() =>
            parsePlanCommand({
              ...base,
              action: 'generate',
              revision: 0,
              approved: false,
              roots: ['./'],
              backend: initial.backend,
              key: 'first',
            }),
          );
          assert.throws(() =>
            parsePlanCommand({ ...planning, action: 'inspect', workspace: root }),
          );
          await assert.rejects(
            send({
              ...base,
              action: 'generate',
              revision: 0,
              approved: true,
              roots: ['../'],
              backend: initial.backend,
              key: 'first',
            }),
          );
          const split = async (revision: number) => {
            const generate = parsePlanCommand({
              ...base,
              action: 'generate',
              approved: true,
              revision,
              key: crypto.randomUUID(),
              roots: ['./'],
              backend: initial.backend,
            });
            const j = parseJob(await send(generate));
            for (let i = 0; i < 100; i++) {
              await sleep(100);
              const { state } = await inspect();
              if (state.job?.id === j.id && state.job.terminal) {
                assert.equal(state.job.status, 'succeeded', JSON.stringify(state.job));
                return state;
              }
            }
            return assert.fail('split never finished');
          };
          const first = await split(0);
          assert.equal(first.candidate, null);
          assert.ok(first.record);
          const [a, b] = first.record.tasks;
          assert.deepEqual(a.codes, ['DEV-DOC-001']);
          const activeFile = await readFile(ruleFile, 'utf8');
          assert.doesNotMatch(activeFile, /Read the approved file/);
          await writeFile(ruleFile, activeFile.replace('- DEV-DOC-001', ''));
          assert.deepEqual((await inspect()).state.record?.tasks[0].codes, []);
          assert.equal((await overview()).reason, 'stalePlan');
          await assert.rejects(send({ ...base, action: 'confirm', revision: first.revision }));
          await writeFile(ruleFile, activeFile);
          assert.match(
            String(
              await send({ ...planning, action: 'evidence', source: 1, revision: first.revision }),
            ),
            /Private working change/,
          );
          assert.deepEqual(taskGraph([a, b], 2).groups, [[a.id], [b.id]]);
          const duplicate = { ...a, dependsOn: [b.id] };
          assert.deepEqual(taskGraph([duplicate, b], 2).cycles, [[a.id, b.id, a.id]]);
          const save = { ...base, action: 'save', revision: first.revision } as const;
          await assert.rejects(send({ ...save, tasks: [{ ...a, sections: [99] }, b] }));
          await assert.rejects(send({ ...save, tasks: [b] }));
          await send({ ...save, tasks: [a, b].map((t) => ({ ...t, codes: [] })) });
          const uncovered = (await inspect()).state;
          await assert.rejects(send({ ...base, action: 'confirm', revision: uncovered.revision }));
          await send({ ...save, revision: uncovered.revision, tasks: [duplicate, b] });
          await assert.rejects(send({ ...save, tasks: [a, b] }));
          const cycle = (await inspect()).state;
          await assert.rejects(send({ ...base, action: 'confirm', revision: cycle.revision }));
          await send({ ...save, tasks: [a], revision: cycle.revision });
          const gap = (await inspect()).state;
          await assert.rejects(send({ ...base, action: 'confirm', revision: gap.revision }));
          await send({
            ...save,
            revision: gap.revision,
            tasks: [a, { ...b, id: 'new-1', title: 'Manual' }],
          });
          const current = (await inspect()).state;
          assert.notEqual(current.record?.tasks[1].id, 'new-1');
          const other = await split(current.revision);
          assert.ok(other.candidate);
          assert.equal(other.record?.tasks[1].title, 'Manual');
          const compare = { ...base, revision: other.revision, id: other.job!.id };
          await assert.rejects(send({ ...base, revision: other.revision, action: 'confirm' }));
          await send({ ...compare, action: 'keep' });
          const confirm = { ...base, action: 'confirm', revision: current.revision } as const;
          if (!trace) {
            await writeFile(file, 'Changed');
            await assert.rejects(send(confirm));
            assert.equal((await flow()).ready, false);
            const impacted = await inspect();
            assert.equal(impacted.state.approved, false);
            assert.ok(impacted.impact?.points.includes(1));
            assert.deepEqual(impacted.impact?.sections, []);
            await writeFile(file, 'Original need');
          }
          await send(confirm);
          const frozen = (await inspect()).state;
          assert.ok(frozen.confirmed);
          assert.equal((await overview()).reason, 'select');
          await assert.rejects(send({ ...save, tasks: [a, b], revision: frozen.revision }));
          const codingTarget = { ...target, operation: 'coding' } as const;
          const selection = {
            ...codingTarget,
            action: 'preview',
            version: base.version,
            revision: frozen.revision,
            selected: [frozen.record!.tasks[1].id],
            paths: ['src/Example.java', 'src/ExampleTest.java'],
            resume: null,
          } as const;
          const draft = await mutate(await flow(), {
            action: 'draft',
            plan: frozen.revision,
            selected: selection.selected,
          });
          assert.deepEqual(
            draft.state.drafts[0].order,
            frozen.record!.tasks.map((t) => t.id),
          );
          await assert.rejects(
            mutate(draft, { action: 'draft', plan: frozen.revision, selected: selection.selected }),
          );
          await assert.rejects(
            mutate(draft, {
              action: 'draft',
              plan: frozen.revision - 1,
              selected: selection.selected,
            }),
          );
          const another = await mutate(draft, {
            action: 'draft',
            plan: frozen.revision,
            selected: [frozen.record!.tasks[0].id],
          });
          assert.equal(another.state.drafts.length, 2);
          await mutate(another, { action: 'drop', id: another.state.drafts[1].id });
          const preview = (extra: object = {}) =>
            send(parseCodingCommand({ ...selection, ...extra }));
          await assert.rejects(preview());
          await writeFile(java, 'class Example {}');
          await assert.rejects(preview({ paths: ['../Example.java'] }));
          await assert.rejects(preview({ paths: ['src/build.rs'] }));
          await assert.rejects(preview({ selected: ['b'.repeat(64)] }));
          splitting = false;
          const pendingDesign = await generate((await page()).baseline.version);
          assert.ok(pendingDesign.candidate);
          await assert.rejects(preview());
          await send({ ...target, action: 'discard', id: pendingDesign.job!.id });
          splitting = true;
          const access = parsePreview(await preview());
          assert.deepEqual(
            access.order,
            frozen.record!.tasks.map((t) => t.id),
          );
          const command = {
            ...selection,
            action: 'start',
            ticket: access.ticket,
            key: 'coding-1',
            approved: true,
            checks: true,
          };
          assert.throws(() => parseCodingCommand({ ...command, checks: false }));
          assert.throws(() => parseCodingCommand({ ...command, workspace: root }));
          const different = parsePreview(await preview());
          await assert.rejects(
            send(
              parseCodingCommand({
                ...command,
                ticket: different.ticket,
                paths: ['src/Example.java'],
              }),
            ),
          );
          onFirstCheckpoint = async () => {
            const live = await flow();
            assert.ok(live.state.writer);
            await assert.rejects(send({ ...base, revision: frozen.revision, action: 'revise' }));
            assert.equal((await inspect()).state.revision, frozen.revision);
            await mutate(await flow(), { action: 'pause' });
          };
          const started = parseJob(await send(parseCodingCommand(command)));
          await assert.rejects(send(parseCodingCommand(command)));
          const finish = async (id: string) => {
            for (let i = 0; i < 150; i++) {
              const value = parseCodingState(await send({ ...codingTarget, action: 'inspect' }));
              if (value?.job.id === id && value.job.terminal) return value;
              await sleep(100);
            }
            return assert.fail('coding did not settle');
          };
          const suspended = await finish(started.id);
          assert.equal(suspended.job.status, 'interrupted', JSON.stringify(suspended.job));
          assert.equal(suspended.data.steps.length, 1);
          assert.equal(coding, 1);
          const held = await flow();
          assert.equal(held.state.paused, true);
          assert.equal(held.state.writer, null);
          assert.equal(held.state.events[0].action, 'pause');
          await mutate(held, { action: 'resume' });
          const checkpoint = parsePreview(await preview({ resume: started.id }));
          const resumedRun = parseJob(
            await send(
              parseCodingCommand({
                ...command,
                ticket: checkpoint.ticket,
                resume: started.id,
                key: 'coding-checkpoint',
              }),
            ),
          );
          const failed = await finish(resumedRun.id);
          assert.equal(failed.job.error, runErrors.codingScope, JSON.stringify(failed.job));
          assert.equal(failed.data.steps.length, 1);
          assert.equal((await flow()).state.drafts.length, 0);
          assert.equal(failed.data.files[0].after, 'class Example { int first; }');
          const resume = parsePreview(await preview({ resume: resumedRun.id }));
          assert.equal(resume.completed, 1);
          const restarted = parseJob(
            await send(
              parseCodingCommand({
                ...command,
                ticket: resume.ticket,
                resume: resumedRun.id,
                key: 'coding-2',
              }),
            ),
          );
          const done = await finish(restarted.id);
          assert.equal(done.job.status, 'succeeded', JSON.stringify(done.job));
          assert.equal(coding, 3);
          assert.equal(done.data.files[0].after, 'class Example { int first, second; }');
          assert.equal(done.data.files[0].before, 'class Example {}');
          assert.deepEqual(done.data.files[1], {
            path: 'src/ExampleTest.java',
            before: null,
            after: 'class ExampleTest {}\n',
          });
          taskIds = done.data.order;
          const review = (r: object) =>
            send(
              parseCodingCommand({
                ...codingTarget,
                action: 'review',
                request: { run: done.job.id, ...r },
              }),
            );
          const view = async (version = 0) =>
            parseReview(await review({ action: 'view', version }));
          const launch = async (issue: number) => {
            onRepair = async () => {
              const active = await flow();
              assert.ok(active.state.writer);
              await assert.rejects(send({ ...base, revision: frozen.revision, action: 'revise' }));
              assert.equal((await inspect()).state.revision, frozen.revision);
            };
            const { data } = await view();
            const choice = { issue, stamp: data.stamp };
            const access = parseReviewPreview(await review({ action: 'preview', ...choice }));
            const request = {
              ...choice,
              action: 'start',
              ticket: access.ticket,
              approved: true,
              key: crypto.randomUUID(),
            };
            const job = parseJob(await review(request));
            await assert.rejects(review(request));
            for (let i = 0; i < 300; i++) {
              const next = await view(data.version);
              if (next.job?.id === job.id && next.job.terminal) return next;
              await sleep(100);
            }
            return assert.fail('review did not settle');
          };
          const incomplete = await launch(0);
          assert.equal(incomplete.job?.status, 'failed');
          assert.equal(incomplete.data.rounds, 0);
          assert.equal(incomplete.data.page.report, null);
          assert.equal(incomplete.job?.error, runErrors.reviewIncomplete);
          // Role three omitted its scope. Keep two accepted reports and resume at role three.
          const interrupted = await launch(0);
          assert.equal(interrupted.job?.status, 'failed');
          assert.equal(interrupted.data.rounds, 2);
          assert.equal(interrupted.job?.error, runErrors.reviewIncomplete);
          const reviewed = await launch(0);
          assert.equal(reviewed.job?.total, 3);
          assert.deepEqual(
            reviewed.data.page.report?.reviews.map((r) => r.role),
            [1, 2, 3, 4, 5],
          );
          assert.equal(reviewed.job?.status, 'succeeded', JSON.stringify(reviewed.job));
          assert.equal(reviewed.data.rounds, 5);
          assert.deepEqual(
            reviewed.data.page.report?.reviews.map((r) => r.read.length),
            [1, 1, 0, 0, 0],
          );
          assert.equal(reviewed.data.page.threads[0].finding.level, 'block');
          const summary = await overview();
          assert.equal(summary.reason, 'blocker');
          assert.equal(summary.done, 2);
          assert.equal(summary.version, 1);
          const beforeRepair = await flow();
          assert.equal(beforeRepair.state.runs[0].review?.ready, false);
          assert.equal(beforeRepair.state.runs[0].review?.rounds, 5);
          const note = {
            action: 'note',
            stamp: reviewed.data.stamp,
            finding: {
              anchor: anchor(taskIds[0]),
              level: 'question',
              message: 'What about tests?',
            },
          };
          await assert.rejects(
            review({
              ...note,
              finding: { ...note.finding, anchor: { ...anchor(taskIds[0]), line: 999 } },
            }),
          );
          const noted = parseReview(await review(note));
          await assert.rejects(review(note));
          await assert.rejects(
            review({
              action: 'decide',
              stamp: noted.data.stamp,
              issue: 1,
              decision: 'defer',
              text: 'skip',
            }),
          );
          const repaired = await launch(1);
          assert.equal(repaired.job?.status, 'succeeded', JSON.stringify(repaired.job));
          const updated = await view();
          assert.equal(updated.data.version, 2);
          assert.equal((await overview()).version, 2);
          const archive = { ...flowTarget, action: 'history', run: restarted.id, version: 1 };
          const original = parseBatchHistory(await delivery(archive));
          assert.deepEqual(original.run.files, done.data.files);
          assert.equal((await flow()).state.runs[0].version, 2);
          assert.ok(parseBatchHistory(await delivery({ ...archive, version: 2 })).run.steps.length);
          await assert.rejects(delivery({ ...archive, version: 3 }));
          await assert.rejects(delivery({ ...archive, run: 'not-a-real-run' }));
          await assert.rejects(delivery({ ...archive, directory: 'other' }));
          assert.equal(updated.data.page.report, null);
          assert.match(updated.data.page.files[0].after, /corrected/);
          assert.match((await view(1)).data.page.files[0].after, /second/);
          await assert.rejects(review({ ...note, stamp: noted.data.stamp }));
          const checked = await launch(0);
          assert.equal(checked.job?.status, 'succeeded', JSON.stringify(checked.job));
          assert.equal(checked.data.rounds, 5);
          assert.equal(checked.data.coverage.total, 1);
          assert.deepEqual(checked.data.coverage.blocked, []);
          assert.deepEqual(checked.data.page.threads.map(isOpen), [false, true]);
          await matchRules();
          const prepare = { action: 'prepareRelease', run: done.job.id, version: 2 };
          await assert.rejects(mutate(await flow(), prepare));
          const settled = parseReview(
            await review({
              action: 'decide',
              stamp: checked.data.stamp,
              issue: 2,
              decision: 'resolve',
              text: 'Inspected second assertion',
            }),
          );
          assert.deepEqual(settled.data.page.threads.map(isOpen), [false, false]);
          await assert.rejects(readFile(join(root, 'src', 'ExampleTest.java')), { code: 'ENOENT' });
          assert.equal(await readFile(java, 'utf8'), 'class Example {}');
          assert.equal(git('diff', '--cached', '--name-only').toString(), '');
          git('config', 'user.name', 'author');
          git('config', 'user.email', 'devdoc@example.com');
          await assert.rejects(mutate(await flow(), { ...prepare, version: 1 }));
          assert.equal((await flow()).state.runs[0].review?.ready, true);
          const ready = await mutate(await flow(), prepare);
          const release = ready.state.release;
          assert.ok(release && !release.published);
          const publish = {
            action: 'publish',
            approved: true,
            checks: true,
            commit: release.commit,
          };
          assert.equal(git('rev-parse', 'HEAD').toString().trim(), release.base);
          libraryRevision = 'b'.repeat(64);
          await assert.rejects(mutate(ready, publish));
          assert.equal(git('rev-parse', 'HEAD').toString().trim(), release.base);
          libraryRevision = revision;
          await rm(ruleFile);
          assert.equal((await flow()).ready, false);
          assert.equal((await overview()).reason, 'staleRules');
          await assert.rejects(mutate(ready, publish));
          await writeFile(ruleFile, activeFile.replace('- DEV-DOC-001', ''));
          await assert.rejects(mutate(await flow(), publish));
          assert.equal(git('rev-parse', 'HEAD').toString().trim(), release.base);
          await writeFile(ruleFile, activeFile);
          assert.throws(() => mutate(ready, { ...publish, checks: false }));
          await assert.rejects(mutate(ready, { ...publish, commit: '0'.repeat(40) }));
          await writeFile(java, 'Private working change');
          await assert.rejects(mutate(ready, publish));
          assert.equal(await readFile(java, 'utf8'), 'Private working change');
          await writeFile(java, 'class Example {}');
          if (trace) {
            const branch = ready.state.destination?.branch;
            assert.equal(branch, release.branch);
            assert.match(release.branch, /^hotfix\//);
            git('branch', release.branch, release.base);
            await assert.rejects(mutate(ready, publish));
            assert.equal(git('rev-parse', release.branch).toString().trim(), release.base);
            git('branch', '-d', release.branch);
          }
          const delivered = await mutate(ready, publish);
          assert.ok(delivered.state.release?.published);
          assert.equal(delivered.state.next, 'delivered');
          assert.equal((await overview()).reason, 'delivered');
          assert.deepEqual((await mutate(ready, publish)).state.release, delivered.state.release);
          if (trace) {
            assert.equal(git('branch', '--show-current').toString().trim(), 'main');
            assert.equal(git('rev-parse', 'HEAD').toString().trim(), release.base);
            assert.equal(git('rev-parse', release.branch).toString().trim(), release.commit);
            assert.equal(
              git('rev-parse', release.branch + '^')
                .toString()
                .trim(),
              release.base,
            );
            assert.match(git('show', release.branch + ':src/Example.java').toString(), /corrected/);
            assert.equal(git('status', '--porcelain', '-uno').toString(), '');
            assert.equal(await readFile(java, 'utf8'), 'class Example {}');
            assert.equal(delivered.state.destination?.moved, false);
            git('branch', '-f', release.branch, release.base);
            assert.equal((await flow()).state.destination?.moved, true);
            assert.equal(git('rev-parse', release.branch).toString().trim(), release.base);
            return;
          }
          assert.equal(git('rev-parse', 'HEAD').toString().trim(), release.commit);
          assert.equal(git('rev-parse', 'HEAD^').toString().trim(), release.base);
          assert.match(await readFile(java, 'utf8'), /corrected/);
          assert.equal(git('status', '--porcelain', '-uno').toString(), '');
          // Keep the published branch and return to the original fixture for revision tests.
          git('branch', '-m', 'tested-release');
          git('switch', '-q', '-c', 'feature/' + directory, release.base);
          await writeFile(java, 'Private working change');
          await send({ ...base, revision: frozen.revision, action: 'revise' });
          const revised = (await inspect()).state;
          assert.equal(revised.confirmed, null);
          assert.equal((await overview()).reason, 'confirm');
          const replacement = await split(revised.revision);
          await send({
            ...base,
            revision: revised.revision,
            id: replacement.job!.id,
            action: 'replace',
          });
          assert.equal((await inspect()).state.record?.tasks[1].title, 'second');
          assert.equal((await inspect(frozen.revision)).state.record?.tasks[1].title, 'Manual');
          await assert.rejects(inspect(current.revision));
          const designFile = join(root, 'docs', directory, 'Example-技术方案.md');
          await writeFile(designFile, '# User design\n\n## Change\nUpdated');
          const manual = await inspect();
          assert.equal(manual.state.approved, false);
          await assert.rejects(send({ ...base, action: 'approve' }));
          await send({ ...planning, action: 'approve', version: manual.baseline.version });
          assert.equal((await inspect()).state.approved, true);
          await assert.rejects(
            send({
              ...base,
              version: manual.baseline.version,
              revision: manual.state.revision,
              action: 'confirm',
            }),
          );
          await writeFile(designFile, '代码基线 ' + '0'.repeat(40) + '\n');
          const detached = await inspect();
          assert.equal(detached.compatible, false);
          await assert.rejects(
            send({ ...planning, action: 'approve', version: detached.baseline.version }),
          );
          assert.equal(await readFile(java, 'utf8'), 'Private working change');
        } finally {
          await supervisor.close();
        }
      });
    },
  );

test('one hundred references share a real anchor but cannot mask missing reads or protected sources', async () => {
  const { proof, role } = JSON.parse(
    await readFile('tests/fixtures/rule-proof-contract.json', 'utf8'),
  );
  const g = proofGroup(proof);
  const files = [{ path: g.path, after: 'validate(input)' }];
  const scope = { assigned: () => g.codes, codes: () => g.codes, canExclude: () => false };
  checkGroups([g], scope, files);
  const existing = { ...g, kind: 'existing' as const, path: 'src/Boundary.ts' };
  assert.throws(() => checkGroups([existing], scope, files));
  checkGroups([existing], scope, files, [{ path: existing.path, start: 1, end: 2 }]);
  assert.equal(g.codes.length, 100);
  assert.throws(() => proofGroup({ ...proof, codes: [...g.codes, g.codes[0]] }));
  assert.throws(() => checkGroups([{ ...g, line: 2 }], scope, files));
  assert.throws(() => checkGroups([{ ...g, codes: g.codes.slice(1) }], scope, files));
  assert.throws(() => checkGroups([g], { ...scope, codes: () => g.codes.slice(1) }, files));
  assert.throws(() =>
    checkGroups([g], { ...scope, assigned: () => [...g.codes, 'DEV-NEW-001'] }, files),
  );
  assert.throws(() => checkGroups([{ ...g, kind: 'outside' }], scope, files));
  const { read: _read, ...assessment } = role;
  const receipt = { ...assessment, checks: [], findings: [], followup: [] };
  assert.equal(parseReport(receipt).exceptions.length, 1);
  assert.throws(() => parseReport({ ...receipt, covered: [1, 1] }));
  assert.throws(() => parseReport({ ...receipt, role: 6 }));
});

test('generated subheadings stay within their chapter and source ranges stay out of rule references', () => {
  const body = '## Detail\n### Test\n~~~md\n## Preserve\n~~~\n###### Last';
  const nested = nestSectionBody(body);
  assert.equal(nested, '### Detail\n#### Test\n~~~md\n## Preserve\n~~~\n###### Last');
  assert.equal(nestSectionBody(nested), nested);
  assert.deepEqual(designSections('## One\n' + nested + '\n## Two'), [
    { title: 'One', line: 1 },
    { title: 'Two', line: 8 },
  ]);
  const plan = planRules(
    {
      requirement: 'L67-68 DEV-DOC-001',
      design: 'E20 L88-101 UNKNOWN-009',
      required: [],
      entries: ['projects/devdoc'],
    },
    standards,
  );
  assert.deepEqual([...plan.ids.keys()], ['DEV-DOC-001', 'UNKNOWN-009']);
  assert.deepEqual([...plan.missing], ['UNKNOWN-009']);
});
