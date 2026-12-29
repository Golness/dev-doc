/** Offline integration with the bundled skill and built DSH. Only the model and ES are fixtures. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const packages = resolve(process.argv[2] ?? '../deepseek-harness', 'packages');
const fromDSH = createRequire(join(packages, 'subagent/subagent/package.json'));
const load = (path) => import(pathToFileURL(join(packages, path, 'lib/index.js')).href);
const { Context } = await import(pathToFileURL(fromDSH.resolve('@deepseek-ai/cordis')).href);
const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load(
  'test-support/agent-loop-testkit',
);
const file = resolve('.cache/tests/trace-native.mjs');
await build({
  stdin: {
    contents: [
      "export {Supervisor,agentOperation} from './src/host/execution/supervisor';",
      "export {AgentRunner} from './src/host/execution/runner';",
      "export {AgentModels} from './src/host/execution/models';",
      "export {parentId} from './src/host/execution/parents';",
      "export {SkillManager} from './src/host/skills/manager';",
      "export {SkillStore} from './src/host/skills/store';",
      "export {registerShell} from './src/host/skills/task';",
      "export {PromptSkills} from './src/host/execution/skills';",
      "export {Diagnoses} from './src/host/traceDiagnosis';",
      "export {diagnosisRecipe,parseTraceResult} from './src/shared/trace';",
      "export {parseCommand} from './src/shared/workspace';",
      "export {workerTest} from './tests/support/agentWorker';",
      'export {MockAdapter,toolCallResponse,textResponse} from ' +
        JSON.stringify(join(packages, 'core/agent-loop/tests/mock-adapter.ts')) +
        ';',
    ].join('\n'),
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  loader: { '.jsonc': 'text' },
  outfile: file,
  plugins: [
    {
      name: 'dsh-modules',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\// }, (args) => ({
          path: pathToFileURL(createRequire(args.importer).resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});
const {
  Supervisor,
  agentOperation,
  AgentRunner,
  AgentModels,
  parentId,
  SkillManager,
  SkillStore,
  registerShell,
  PromptSkills,
  Diagnoses,
  diagnosisRecipe,
  parseTraceResult,
  parseCommand,
  workerTest,
  MockAdapter,
  toolCallResponse,
  textResponse,
} = await import(pathToFileURL(file).href);
const ctx = new Context();
const vault = new Context();
const root = await mkdtemp(join(tmpdir(), 'devdoc-native-trace-'));
const path = join(root, 'repo');
const traceId = randomUUID();
const evidence = 'Example.java failed with missing value ' + randomUUID();
let hits = 0,
  head;
const password = randomUUID();
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method !== 'POST' || req.url !== '/fixture-test/_search' || !raw.includes(traceId)) {
    res.writeHead(403).end();
    return;
  }
  hits++;
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({
      timed_out: false,
      _shards: { failed: 0 },
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _index: 'fixture-test',
            _source: {
              message: evidence,
              traceId,
              environment: 'test',
              service: 'fixture',
              deployed: head,
              '@timestamp': '2026-12-24T08:30:00Z',
              event: 'error',
              source: 'src/Example.java',
              complete: true,
            },
          },
        ],
      },
    }),
  );
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  await mkdir(join(path, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(path, 'src/Example.java'), 'class Example {}');
  git('add', 'src');
  git('-c', 'user.email=test@example.com', '-c', 'user.name=fixture', 'commit', '-qm', 'base');
  head = git('rev-parse', 'HEAD');
  await writeFile(
    join(path, '.env'),
    'AI_TEST_ES_URL=' +
      url +
      '\nAI_TEST_ES_INDEX=fixture-test\nAI_TEST_ES_USERNAME=fixture-read\nAI_TEST_ES_PASSWORD=' +
      password +
      '\nAI_PROD_ES_PASSWORD=forbidden\n',
  );
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true });
  await ctx.plugin(await load('session/session-persistence-jsonl'), {
    root: join(root, 'sessions'),
  });
  const loop = await mountAgentLoopTestHarness(ctx);
  for (const name of [
    'subagent/subagent',
    'subagent/subagent-spawn-in-process',
    'subprocess/subprocess-local',
    'shell/shell-env',
    'shell/pwsh-local',
    'shell/tool-pwsh',
    'skill/skill',
    'skill/skill-filesystem',
    'skill/tool-skill',
  ]) {
    const p = await load(name);
    await ctx.plugin(
      p.default ?? p,
      name === 'skill/skill-filesystem'
        ? { watch: false }
        : name === 'shell/tool-pwsh'
          ? { promoteOnTimeout: false }
          : {},
    );
  }
  const skills = new PromptSkills();
  skills.attach(ctx);
  const signal = AbortSignal.timeout(60000);
  registerShell(ctx);
  const skillRoot = resolve('data/skills/trace-diagnose');
  let prelude = '';
  const shell =
    (name, command, description) =>
    ({ messages }) => {
      const prompt = messages
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .map((x) => x.text ?? '')
        .join('\n');
      const prefix = /Start every foreground pwsh command with ("(?:[^"\\]|\\.)*")/.exec(prompt);
      if (prefix) prelude = JSON.parse(prefix[1]);
      assert.ok(prelude, 'task activation prefix');
      return toolCallResponse(name, 'pwsh', { command: prelude + command, description });
    };
  const answer = (line) =>
    textResponse(
      JSON.stringify({
        report: '# Fixture report\n\n' + line,
        repair: {
          source: 'src/Example.java',
          deployed: head,
          service: 'fixture',
          expected: 'class Example',
          reproduction: 'Regression test',
          evidence: line,
        },
      }),
    );
  const failedLine = 'Simulated failure ' + randomUUID();
  const script = [
    toolCallResponse('intake', 'devdoc_read', { paths: ['investigation.json'] }),
    shell(
      'refs',
      'Get-Content -Raw -LiteralPath ' +
        ['README.md', 'references/es-investigation.md', 'references/investigation.md']
          .map((ref) => "'" + join(skillRoot, ref).replaceAll("'", "''") + "'")
          .join(','),
      'Read skill references',
    ),
    shell(
      'logs',
      "if ($env:AI_TEST_ES_URL -ne '" +
        url +
        "' -or $env:AI_TEST_ES_INDEX -ne 'fixture-test' -or !$env:AI_TEST_ES_PASSWORD -or $env:AI_PROD_ES_PASSWORD -or (Test-Path .env)) { throw 'bad scope' }; $r=Invoke-RestMethod -Method Post -Uri ($env:AI_TEST_ES_URL+'/'+$env:AI_TEST_ES_INDEX+'/_search') -ContentType application/json -Body '" +
        JSON.stringify({ query: { term: { traceId } } }) +
        "'; $r.hits.hits[0]._source.message",
      'Read a synthetic trace',
    ),
    shell(
      'source',
      'Get-Content -Raw -LiteralPath (Join-Path $env:AI_PROJECTS_DIR src/Example.java)',
      'Read fixture source',
    ),
    ({ messages }) => {
      const hit = messages.find(
        (message) => message.role === 'tool' && message.toolCallId === 'logs',
      );
      const line = hit?.content[0]?.text.trim();
      assert.equal(line, evidence);
      return answer(line);
    },
    shell(
      'early',
      'Get-Content -Raw -LiteralPath (Join-Path $env:AI_PROJECTS_DIR src/Example.java)',
      'Attempt a read before receiving the task',
    ),
    toolCallResponse('second-intake', 'devdoc_read', { paths: ['investigation.json'] }),
    shell('failure', "Write-Output '" + failedLine + "'; exit 1", 'Failed command'),
    answer(failedLine),
  ];
  const adapter = new MockAdapter(script);
  ctx.llm.registerAdapter(['mock'], adapter);
  const workspace = { id: 'trace-native', path, title: 'Trace fixture', sessionIds: [] };
  const id = parentId(workspace);
  workspace.sessionIds.push(id);
  await loop.create(id, { provider: 'mock', model: 'mock' }, { cwd: path });
  const services = {
    agents: ctx.agents,
    subagents: ctx.subagents,
    tools: ctx.tools,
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
  const models = new AgentModels({});
  models.attach({
    modelController: {
      async catalog() {
        return {
          default: { provider: 'mock', model: 'mock' },
          groups: [{ id: 'mock', name: 'mock', models: [{ id: 'mock', name: 'mock' }] }],
          failures: [],
        };
      },
    },
    effect: ctx.effect.bind(ctx),
  });
  await workerTest(async (native) => {
    const { LocalCredentialProvider } = await load('credentials/credentials-local');
    await vault.plugin(LocalCredentialProvider, {
      path: join(root, 'fixture.credentials.yaml'),
      watch: false,
    });
    assert.ok(vault.credentials);
    const manager = new SkillManager(
      new SkillStore((v, s) => native.request(v, s), vault.credentials),
      (cwd, s) => skills.candidates(cwd, s),
      async () => undefined,
    );
    skills.manage(manager, () => workspace);
    const view = await ctx.skills.list({ cwd: path, signal });
    assert.ok(view.some((x) => x.name === 'trace-diagnose'));
    assert.ok((await skills.list(path, signal)).includes('development-standards'));
    const selection = await manager.action(
      workspace,
      { action: 'read', name: 'trace-diagnose', source: 'bundled', environment: 'TEST' },
      signal,
    );
    const saved = await manager.action(
      workspace,
      {
        action: 'save',
        edit: {
          ...selection,
          mode: 'managed',
          values: { AI_TEST_ES_URL: url, AI_TEST_ES_INDEX: 'fixture-test' },
          secrets: { ES_AUTH: { action: 'replace', parts: ['fixture-read', password] } },
        },
      },
      signal,
    );
    assert.equal(saved.configured[0], 'ES_AUTH');
    assert.ok(!JSON.stringify(saved).includes(password));
    const listed = await vault.credentials.listRecords();
    assert.equal(listed.length, 1);
    const recipe = new Diagnoses(
      { request: (v, s) => native.request(v, s), agentJobs: (v, s) => native.agentJobs(v, s) },
      skills,
      {},
    );
    const supervisor = new Supervisor(
      services,
      native,
      new AgentRunner(1),
      new Map([[diagnosisRecipe, recipe]]),
      models,
    );
    try {
      const command = parseCommand({
        operation: 'startDiagnosis',
        workspaceId: workspace.id,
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
        symptom: '',
      });
      const run = async (input) => {
        let job = await recipe.start(workspace, input, signal, supervisor);
        while (!job.terminal) {
          await delay(100, undefined, { signal });
          job = await agentOperation(
            native,
            supervisor,
            workspace,
            { operation: 'getAgentJob', workspaceId: workspace.id, id: job.id, after: 0 },
            signal,
          );
        }
        return job;
      };
      const job = await run(command);
      assert.equal(
        job.status,
        'succeeded',
        JSON.stringify({ error: job.error, steps: adapter.requests.length, hits }),
      );
      const { directory, path: requirement } = parseTraceResult(job.result);
      const read = async (file) =>
        native.request(
          {
            operation: 'readFile',
            id: workspace.id,
            workspace: path,
            directory,
            path: file,
            expectedProjectPath: 'docs',
          },
          signal,
        );
      assert.equal((await read('diagnosis.md')).text, '# Fixture report\n\n' + evidence);
      assert.ok(requirement && (await read(requirement)).text.includes(evidence));
      assert.equal(hits, 2);
      const seen = (i) => JSON.stringify(adapter.requests[i].messages);
      assert.ok(seen(0).includes('Trace Diagnose') && !seen(0).includes(traceId));
      assert.ok(seen(1).includes(traceId));
      assert.ok(seen(2).includes('ES 多轮取证'));
      assert.ok(seen(3).includes(evidence));
      assert.ok(seen(4).includes('class Example'));
      await manager.action(
        workspace,
        { action: 'save', edit: { ...saved, mode: 'compat', secrets: {} } },
        signal,
      );
      const rejected = await run({ ...command, key: randomUUID() });
      assert.equal(rejected.status, 'succeeded');
      assert.equal(parseTraceResult(rejected.result).path, null);
      assert.ok(!JSON.stringify(adapter.requests).includes(password));
      assert.ok(!seen(6).includes('class Example'));
      assert.ok(seen(7).includes(traceId));
      assert.ok(seen(8).includes('[exit code: 1]'));
      assert.equal(hits, 3);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.equal(ctx.subagents.capacityOf(ctx.agents.get(id)).running, 0);
      console.log(
        'PASS native DSH spawn, bundled trace-diagnose, DSH credentials-local, workspace .env, pwsh, loopback ES fixture, Git, Worker report and requirement, pre-intake guard and report-only evidence fallback',
      );
    } finally {
      recipe.close();
      await supervisor.close();
    }
  });
} finally {
  server.close();
  await ctx.fiber.dispose();
  await vault.fiber.dispose();
  await rm(root, { recursive: true, force: true });
}
