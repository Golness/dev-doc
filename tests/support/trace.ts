import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { workerTest } from './agentWorker';
import { delegationServices } from './delegation';
import { Diagnoses } from '../../src/host/traceDiagnosis';
import { Supervisor, agentOperation } from '../../src/host/execution/supervisor';
import { AgentRunner, type Receipt } from '../../src/host/execution/runner';
import { taskTools } from '../../src/host/execution/resources';
import { AgentModels } from '../../src/host/execution/models';
import { diagnosisRecipe, parseTraceRequest, parseTraceResult } from '../../src/shared/trace';
import { parseCommand } from '../../src/shared/workspace';
import { parseFile } from '../../src/shared/files';
import { parseJob } from '../../src/shared/agentJobs';

export async function diagnose(
  native: Parameters<Parameters<typeof workerTest>[0]>[0],
  root: string,
  profile: string,
  head: string,
) {
  const { workspace, ctx } = delegationServices('w', root);
  const path = join(profile, 'SKILL.md');
  await mkdir(join(profile, 'references'));
  const files = [
    'SKILL.md',
    'README.md',
    'references/es-investigation.md',
    'references/investigation.md',
  ];
  for (const file of files) await writeFile(join(profile, file), file);
  const recipe = new Diagnoses(
    { request: (v, s) => native.request(v, s), agentJobs: (v, s) => native.agentJobs(v, s) },
    {
      locate: async () => ({
        provider: 'user',
        path,
        resourceBase: undefined,
        load: async () => 'test skill',
      }),
    },
    {},
    async (request, claim) =>
      request.traceId === traceId &&
      claim.evidence === 'Example failed at line 18' &&
      claim.service === 'fixture',
  );
  const traceId = 'private-trace';
  const input = parseTraceRequest({
    operation: 'startDiagnosis',
    workspaceId: 'w',
    traceId,
    environment: 'test',
    date: '2026-12-24',
    developer: 'author',
    project: 'docs',
    branch: 'main',
    head,
    mode: 'repair',
    approved: true,
    key: randomUUID(),
    time: '',
    symptom: 'Error',
  });
  assert.deepEqual(parseCommand(input), input);
  for (const diff of [
    { environment: undefined },
    { environment: '' },
    { environment: 'all' },
    { traceId: 'a b' },
    { approved: false },
    { workspace: root },
    { tool: 'mcp__override__execute' },
  ])
    assert.throws(() => parseCommand({ ...input, ...diff }));
  let scenario = 'missing';
  let executions = 0;
  let failure: unknown;
  class TestHost extends Supervisor {
    override async runOnce(
      ...[, call, { signal }]: Parameters<Supervisor['runOnce']>
    ): Promise<Receipt> {
      try {
        executions++;
        assert.equal(call.skill?.source.name, 'trace-diagnose');
        assert.match(call.skill.content[0].text, /test skill/);
        assert.equal(call.access?.nativeTools, true);
        assert.equal(call.access?.edits, false);
        assert.doesNotMatch(call.prompt, /private-trace/);
        const scope = call.nativeScope;
        assert.ok(scope);
        assert.equal(scope.ready(), false);
        const tools = taskTools(call);
        assert.deepEqual(
          tools.map((t) => t.name),
          ['devdoc_read'],
        );
        const doc = await tools[0].execute({ paths: ['investigation.json'] }, signal);
        assert.match(doc, /private-trace/);
        assert.match(doc, /"environment":"test"/);
        assert.equal(scope.ready(), true);
        const line = 'Example failed at line 18';
        if (scenario !== 'missing')
          scope.observe('pwsh', scenario === 'empty' ? 'No matching records' : line);
        const repair =
          scenario === 'missing' || scenario === 'empty'
            ? null
            : {
                source: scenario === 'no-source' ? 'src/missing.java' : 'src/Example.java',
                deployed: scenario === 'mismatch' ? '0'.repeat(40) : head,
                service: 'fixture',
                expected: 'class Example',
                reproduction: 'Regression',
                evidence: scenario === 'invented' ? 'No such evidence' : line,
              };
        const candidate = JSON.stringify({
          report: '# Original need ' + traceId,
          repair: scenario === 'partial' ? { service: 'fixture' } : repair,
        });
        return {
          cleanup: 'confirmed',
          skillConfirmed: scenario !== 'unconfirmed',
          outcome: { kind: 'completed', candidate },
        };
      } catch (e) {
        failure = e;
        throw e;
      }
    }
  }
  const supervisor = new TestHost(
    ctx,
    native,
    new AgentRunner(2),
    new Map([[diagnosisRecipe, recipe]]),
    new AgentModels({}),
  );
  try {
    const signal = AbortSignal.timeout(25000);
    await assert.rejects(
      recipe.start(workspace, { ...input, head: '0'.repeat(40) }, signal, supervisor),
    );
    for (const kind of [
      'missing',
      'empty',
      'invented',
      'partial',
      'no-source',
      'unconfirmed',
      'mismatch',
      'report',
      'repair',
    ]) {
      scenario = kind === 'report' || kind === 'repair' ? 'ok' : kind;
      const cmd = {
        ...input,
        key: randomUUID(),
        mode: kind === 'report' ? ('report' as const) : ('repair' as const),
      };
      let job = parseJob(await recipe.start(workspace, cmd, signal, supervisor));
      while (!job.terminal) {
        await sleep(50, undefined, { signal });
        job = parseJob(
          await agentOperation(
            native,
            supervisor,
            workspace,
            { operation: 'getAgentJob', workspaceId: 'w', id: job.id, after: 0 },
            signal,
          ),
        );
      }
      if (failure) throw failure;
      assert.doesNotMatch(JSON.stringify(job), /private-trace/);
      if (['unconfirmed'].includes(kind)) {
        assert.equal(job.status, 'failed');
        continue;
      }
      assert.equal(job.status, 'succeeded', JSON.stringify(job));
      const { directory, path } = parseTraceResult(job.result);
      const read = {
        operation: 'readFile',
        id: 'w',
        workspace: root,
        directory,
        path: 'diagnosis.md',
        expectedProjectPath: 'docs',
      };
      assert.equal(parseFile(await native.request(read, signal)).text, '# Original need [trace]');
      const target = {
        operation: 'traceCase' as const,
        workspaceId: 'w',
        expectedProjectPath: 'docs',
        directory,
      };
      const inspect = () => recipe.case(workspace, { ...target, action: 'inspect' }, signal);
      const promote = () => recipe.case(workspace, { ...target, action: 'promote' }, signal);
      const before = await inspect();
      assert.equal(before.eligible, kind === 'report');
      assert.equal(before.path, path);
      if (kind !== 'repair') {
        assert.equal(path, null);
        if (kind === 'report') {
          const count = executions;
          await assert.rejects(
            recipe.case(
              workspace,
              { ...target, expectedProjectPath: 'elsewhere', action: 'promote' },
              signal,
            ),
          );
          const cases = join(profile, 'trace-cases');
          const file = join(
            cases,
            (await readdir(cases))[0],
            directory.slice(6),
            'documents',
            'diagnosis.md',
          );
          await writeFile(file, 'Another report');
          await assert.rejects(promote());
          await writeFile(file, '# Original need [trace]');
          const [first, again] = await Promise.all([promote(), promote()]);
          assert.ok(first.path);
          assert.equal(first.eligible, false);
          assert.deepEqual(first, again);
          assert.deepEqual(await inspect(), first);
          assert.equal(executions, count);
          assert.equal(
            parseFile(await native.request(read, signal)).text,
            '# Original need [trace]',
          );
          assert.match(
            parseFile(await native.request({ ...read, path: first.path }, signal)).text,
            /Regression/,
          );
        } else await assert.rejects(promote());
        continue;
      }
      assert.ok(path);
      const duplicate = parseJob(await recipe.start(workspace, cmd, signal, supervisor));
      assert.equal(duplicate.id, job.id);
      const cases = join(profile, 'trace-cases');
      const documents = join(cases, (await readdir(cases))[0], directory.slice(6), 'documents');
      const original = parseFile(await native.request({ ...read, path }, signal)).text;
      await assert.rejects(
        native.request(
          {
            ...read,
            operation: 'writeFile',
            path,
            expectedText: original,
            text: 'overwritten',
            expectedBranch: 'main',
          },
          signal,
        ),
      );
      return { directory, path, documents, original };
    }
    assert.fail('No repair');
  } finally {
    recipe.close();
    await supervisor.close();
  }
}
