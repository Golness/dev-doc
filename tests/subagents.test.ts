import { delegationServices } from './support/delegation';
import { solutionSchemas } from '../src/host/solutionSchema';
import { parseSolutionOutput } from '../src/shared/solution';
import { type bindTool } from '../src/host/execution/tools';
import test from 'node:test';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { diagnostic } from '../src/host/execution/diagnostic';
import { parseProbeEvent } from '../src/shared/agentProbe';
import { probe } from '../src/host/execution/probe';
import type { ProbeEvent } from '../src/shared/agentProbe';
import { requestWriting, testSubagent } from '../src/client/agentRequests';
import { AgentModels } from '../src/host/execution/models';
import { PromptSkills } from '../src/host/execution/skills';
import { runPrompt, type PromptContext } from '../src/host/execution/prompt';
import { WritingDrafts } from '../src/client/writingDrafts';
import { streamProposal } from '../src/host/execution/stream';
import { optimizeWriting } from '../src/host/writing';
import type { AgentActivity } from '../src/shared/agentRun';
import { parseWritingEvent } from '../src/shared/writing';
import { renderPrompt, parsePrompts, promptCatalog } from '../src/shared/prompts';
import { compareText, decide, mergeText, pending } from '../src/client/textReview';
import { parentId, WorkspaceParents } from '../src/host/execution/parents';
import { parseAgentModel, parseModelCatalog } from '../src/shared/agentModels';

test('delivery prompts keep external work separate and respect profile overrides', () => {
  const values = { documents: '[]', index: 'index', roots: '[]', head: 'head' };
  for (const scene of ['solution', 'taskPlan', 'coding', 'review'] as const) {
    const { prompt } = renderPrompt(scene, undefined, values);
    assert.match(prompt, /未要求的对外契约保持不变/);
    assert.equal(
      renderPrompt(scene, { [scene]: { template: 'custom {head}' } }, values).prompt,
      'custom head',
    );
  }
  assert.match(promptCatalog.solution.template, /目标入口在授权范围外/);
  assert.match(promptCatalog.taskPlan.template, /联调验收任务/);
  assert.doesNotMatch(promptCatalog.review.template, /"role":\s*\d/);
  assert.match(promptCatalog.review.template, /role/);
  assert.deepEqual(solutionSchemas.review.properties.role, { type: 'integer' });
  assert.match(promptCatalog.coding.template, /无需改码的任务返回空 edits/);
});

test('writing prompt defaults, explicit unbinding, single-pass variables and input boundaries', () => {
  const values = { docTypeName: 'Design', path: '$& {instruction}', instruction: '{path}' };
  assert.equal(renderPrompt('writing', undefined, values).skill, 'asd-ste100');
  const reset = parsePrompts({ writing: { template: '', skill: null } });
  const result = renderPrompt('writing', reset, values);
  assert.equal(result.skill, null);
  assert.ok(result.prompt.endsWith(values.path));
  assert.throws(() => parsePrompts({ writing: { template: 'test', skill: '../local' } }));
  assert.throws(() => parsePrompts({ other: { template: 'unregistered' } }));
  assert.throws(() =>
    renderPrompt(
      'writing',
      { writing: { template: '{path}'.repeat(5) } },
      { ...values, path: 'a'.repeat(60000) },
    ),
  );
  const cmd = {
    operation: 'optimizeWriting',
    workspaceId: 'w',
    content: 'text',
    docType: 'requirement',
    instruction: '',
  };
  assert.deepEqual(parseCommand(cmd), cmd);
  for (const bad of [
    { content: ' ' },
    { instruction: 'a'.repeat(4001) },
    { docType: 'other' },
    { prompt: 'x' },
    { skill: 'x' },
    { sessionId: 'x' },
  ]) {
    assert.throws(() => parseCommand({ ...cmd, ...bad }));
  }
});

test('review preserves both texts exactly, including blank lines, CRLF and final newline', () => {
  for (const [before, after] of [
    ['a\n\nb\n', 'a\nq\nb'],
    ['', 'text'],
    ['x\r\n', 'x\n'],
    ['同\n', '同\n'],
    ['a\n'.repeat(12000), 'b\n'.repeat(12000)],
  ]) {
    const review = compareText(before, after);
    assert.equal(mergeText(review), before);
    assert.equal(mergeText(decide(review, 'all', 'reject')), before);
    assert.equal(mergeText(decide(review, 'all', 'accept')), after);
    assert.equal(review.count === 0, before === after);
    if (before.length > 20000) assert.equal(review.whole, true);
  }
});

test('adjacent edits form one decision, additions and removals can be decided independently', () => {
  const review = compareText('a\nb\nc\nd\ne\n', 'A\nB\nc\ne\nf\n');
  assert.equal(review.count, 3);
  const first = decide(review, 1, 'accept');
  const second = decide(first, 2, 'reject');
  const third = decide(second, 3, 'accept');
  assert.deepEqual([review, first, second, third].map(pending), [3, 2, 1, 0]);
  assert.equal(mergeText(third), 'A\nB\nc\nd\ne\nf\n');
  assert.equal(mergeText(decide(third, 1, 'reject')), 'a\nb\nc\nd\ne\nf\n');
  assert.equal(mergeText(decide(third, 'all', 'accept')), 'A\nB\nc\ne\nf\n');
});

const upstream404 =
  'api API error (404): {"message":"openai_error","type":"bad_response_status_code","param":"","code":"bad_response_status_code"}';

test('probe diagnostic preserves the upstream failure but not credentials or request data', () => {
  assert.equal(
    diagnostic({ code: 'PI_AI_ERROR', message: upstream404 }),
    'PI_AI_ERROR\n' + upstream404,
  );
  const detail = diagnostic({
    code: 'UPSTREAM',
    status: 401,
    message:
      'denied {"error":{"message":"invalid sk-abcdef1234","type":"invalid_key"},"headers":{"Authorization":"Bearer raw"},"request":{"prompt":"private"}}',
  });
  assert.match(detail ?? '', /UPSTREAM · HTTP 401\ndenied/);
  assert.doesNotMatch(detail ?? '', /abcdef|raw|private|Authorization/);
  for (const msg of [
    'bad Authorization: Bearer secretvalue',
    'bad api_key=secretvalue',
    'bad https://host/v1?key=secretvalue',
    'bad D:\\secretvalue\\file',
    'bad /home/secretvalue',
  ]) {
    assert.doesNotMatch(diagnostic(new Error(msg)) ?? '', /secretvalue/);
  }
  assert.equal(
    diagnostic({
      get message() {
        throw Error('getter');
      },
    }),
    undefined,
  );
  assert.equal(diagnostic({ message: '字'.repeat(9000) })?.length, 1024);
  assert.doesNotMatch(diagnostic({ code: 'sk-secretvalue', message: 'bad' }) ?? '', /secretvalue/);
  const failure = { phase: 'failed', code: 'MODEL_FAILED', elapsedMs: 10 };
  assert.deepEqual(parseProbeEvent(failure), failure);
  for (const detail of [null, 123, {}, '  ', 'x'.repeat(1025)])
    assert.throws(() => parseProbeEvent({ ...failure, detail }), /AGENT_TEST_STREAM/);
  assert.throws(
    () => parseProbeEvent({ ...failure, detail: 'ok', stack: 'hidden' }),
    /AGENT_TEST_STREAM/,
  );
});

test('probe and writing streams handle split UTF-8 and reject truncated or invalid replies', async (t) => {
  const input = { workspaceId: 'w', selection: { provider: 'p', model: 'm' } };
  const signal = AbortSignal.timeout(2000);
  let payload = '{"phase":"completed","reply":"成功","elapsedMs":40}\n';
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of new TextEncoder().encode(payload))
              controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      ),
  );
  assert.deepEqual((await testSubagent(input, signal).next()).value, {
    phase: 'completed',
    reply: '成功',
    elapsedMs: 40,
  });
  payload = '{"phase":"starting","elapsedMs":5}\n';
  const interrupted = testSubagent(input, signal);
  await interrupted.next();
  await assert.rejects(interrupted.next(), /AGENT_TEST_STREAM/);
  payload = '{"phase":"completed","reply":"","elapsedMs":1}\n';
  await assert.rejects(testSubagent(input, signal).next(), /AGENT_TEST_STREAM/);
  const writing = () =>
    requestWriting(
      { workspaceId: 'w', content: 'A', docType: 'design', instruction: '' },
      signal,
      () => {},
    );
  payload = '{"phase":"waiting","reasoning":0,"output":0}\n';
  await assert.rejects(writing(), /INVALID_RESPONSE/);
  payload += '{"phase":"completed","proposal":{"content":"建议","missingSkill":null}}\n';
  assert.deepEqual(await writing(), { content: '建议', missingSkill: null });
  payload = '{"phase":"failed","error":"MODEL_FAILED"}\n';
  await assert.rejects(writing(), /MODEL_FAILED/);
  const activity = { phase: 'thinking', output: 0, reasoning: 10 };
  const subagent = {
    parentSessionId: 'dev-doc-' + 'a'.repeat(64),
    childSessionId: '01234567-89ab-4def-8123-456789abcdef',
    mode: 'continuable',
  };
  assert.deepEqual(parseWritingEvent({ ...activity, subagent }), { ...activity, subagent });
  for (const extra of [
    { subagent: null },
    { subagent: { ...subagent, childSessionId: 'other' } },
    { subagent: { ...subagent, parentSessionId: 'foreground' } },
    { subagent: { ...subagent, mode: 'one-shot' } },
    { subagent: { ...subagent, text: 'private' } },
    { phase: 'starting', subagent },
    { reasoning: -1 },
    { output: 1.5 },
    { text: 'private' },
    { phase: 'other' },
  ]) {
    assert.throws(() => parseWritingEvent({ ...activity, ...extra }));
  }
});

function fixtureModels(config: { subagentModel?: import('../src/shared/agentModels').AgentModel }) {
  const service = new AgentModels(config);
  service.attach({
    modelController: {
      async catalog() {
        return {
          default: { provider: 'main', model: 'same', reasoningEffort: 'medium' },
          groups: [
            {
              id: 'main',
              name: 'Main',
              models: [
                {
                  id: 'same',
                  name: 'Same',
                  reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] },
                },
              ],
            },
            {
              id: 'custom',
              name: 'Custom',
              models: [
                {
                  id: 'same',
                  name: 'Same',
                  reasoning: {
                    defaultEffort: 'low',
                    efforts: [
                      { id: 'low', name: 'Low' },
                      { id: 'high', name: 'High' },
                    ],
                  },
                },
                { id: 'basic', name: 'Basic' },
              ],
            },
          ],
          failures: [{ message: 'SECRET' }],
        };
      },
    },
    effect() {},
  });
  return service;
}
test('one cancelled catalog reader does not cancel a sibling or release DSH early', async () => {
  const service = new AgentModels({});
  const gate = deferred<void>();
  let reads = 0;
  let dispose = async () => {};
  service.attach({
    modelController: {
      async catalog() {
        reads++;
        await gate.promise;
        return { default: { provider: 'a', model: 'b' }, groups: [], failures: [] };
      },
    },
    effect(setup) {
      dispose = setup();
    },
  });
  const controller = new AbortController();
  const first = service.catalog(controller.signal);
  const second = service.catalog(new AbortController().signal);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(reads, 1);
  gate.resolve();
  assert.deepEqual((await second).models, []);
  await dispose();
  await assert.rejects(service.catalog(new AbortController().signal), /AGENT_CATALOG_UNAVAILABLE/);
});
test('a replaced model controller cannot deliver a late result or detach the new binding', async () => {
  const service = new AgentModels({});
  const signal = new AbortController().signal;
  const gate = deferred<void>();
  let detach = async () => {};
  const catalog = { default: { provider: 'p', model: 'm' }, groups: [], failures: [] };
  service.attach({
    modelController: {
      async catalog() {
        await gate.promise;
        return catalog;
      },
    },
    effect(setup) {
      detach = setup();
    },
  });
  const old = service.catalog(signal);
  service.attach({
    modelController: {
      async catalog() {
        return catalog;
      },
    },
    effect() {},
  });
  const close = detach();
  gate.resolve();
  await assert.rejects(old, /AGENT_CATALOG_UNAVAILABLE/);
  await close;
  assert.equal((await service.catalog(signal)).default.model, 'm');
});

test('DSH catalog, model-specific efforts, live default and removed routes', async () => {
  const config: { subagentModel?: import('../src/shared/agentModels').AgentModel } = {};
  const service = fixtureModels(config);
  const signal = new AbortController().signal;
  const catalog = parseModelCatalog(await service.catalog(signal));
  assert.equal(catalog.partial, true);
  assert.equal(catalog.models.length, 3);
  assert.ok(!JSON.stringify(catalog).includes('SECRET'));
  assert.deepEqual(await service.options(signal), {
    provider: 'main',
    model: 'same',
    reasoningEffort: 'medium',
  });
  config.subagentModel = { provider: 'custom', model: 'same' };
  assert.equal((await service.options(signal)).reasoningEffort, 'low');
  config.subagentModel.reasoningEffort = 'high';
  assert.equal((await service.options(signal)).reasoningEffort, 'high');
  config.subagentModel.model = 'basic';
  await assert.rejects(service.options(signal), /AGENT_MODEL_UNAVAILABLE/);
  delete config.subagentModel.reasoningEffort;
  assert.equal((await service.options(signal)).reasoningEffort, undefined);
  config.subagentModel.model = 'removed';
  await assert.rejects(service.options(signal), /AGENT_MODEL_UNAVAILABLE/);
  assert.throws(() => parseAgentModel({ ...config.subagentModel, token: 'bad' }));
});
import { AgentProgress } from '../src/client/agentJobs';
import assert from 'node:assert/strict';
import { workerTest } from './support/agentWorker';
import { brandString, type Branded } from '@deepseek-ai/dsh-brand';
import { defaults } from '../src/shared/defaults';
import { AgentRunner, type Activation, type Owner } from '../src/host/execution/runner';
import { ReasoningLoop } from '../src/host/subagents/reasoningLoop';
import { Supervisor, agentOperation, type Recipe } from '../src/host/execution/supervisor';
import type { Services } from '../src/host/execution/activation';
import type { RegisteredWorkspace } from '../src/host/contracts';
import { parseCommand } from '../src/shared/workspace';
import { parseJob } from '../src/shared/agentJobs';
import sample from './fixtures/agent-contract.json';

const call = { label: 'test', prompt: 'input', tools: [] };

test('reasoning loops span arbitrary deltas and a wrapped window, but never separate blocks', () => {
  const loop = new ReasoningLoop();
  const period = Array.from({ length: 5759 }, (_, i) => String.fromCharCode(0x4000 + i)).join('');
  const prefix = Array.from({ length: 12000 }, (_, i) => String(i)).join(',');
  const input = prefix + period.repeat(4);
  const threshold = prefix.length + period.length * 3;
  let hit = 0;
  for (let i = 0; i < input.length; i += 17) {
    if (loop.push(input.slice(i, i + 17))) {
      hit = i + 17;
      break;
    }
  }
  assert.ok(hit >= threshold && hit < threshold + 256 + 17);
  const blocks = new ReasoningLoop();
  for (const part of [
    period.repeat(2),
    period,
    'short'.repeat(100),
    period + '!' + period.repeat(2),
  ]) {
    assert.equal(blocks.push(part), false);
    assert.equal(blocks.finish(), false);
  }
  assert.equal(blocks.push('!' + period.repeat(3)), false);
  assert.equal(blocks.finish(), true);
});

test('catalog calls preserve early model activity and withhold unconfirmed results', async () => {
  const progress: AgentActivity[] = [];
  const signal = new AbortController().signal;
  let cleaned = false;
  const context: PromptContext = {
    workspace: {
      id: brandString<RegisteredWorkspace['id']>('prompt'),
      path: process.cwd(),
      title: 'Prompt',
      sessionIds: [],
    },
    skills: {
      async prepare(cwd, task, caller) {
        assert.equal(cwd, process.cwd());
        assert.equal(caller, signal);
        assert.equal(task.skill, 'asd-ste100');
        return { prompt: task.prompt };
      },
    },
    supervisor: {
      async runOnce(workspace, call, hooks) {
        assert.equal(workspace, context.workspace);
        assert.equal(call.prompt, 'Only {instruction}');
        assert.deepEqual(call.tools, []);
        assert.equal(hooks.signal, signal);
        hooks.onActivity?.('starting');
        hooks.onModel?.('thinking', 3);
        hooks.onActivity?.('executing');
        hooks.onModel?.('generating', 2);
        hooks.onActivity?.('cleaning');
        return {
          cleanup: cleaned ? 'confirmed' : 'unknown',
          outcome: { kind: 'completed', candidate: 'ok' },
        };
      },
    },
    prompts: { writing: { template: 'Only {path}' } },
    signal,
    executionMs: 2000,
    report: (event) => progress.push(event),
  };
  const run = () =>
    runPrompt(context, 'writing', 'Test', {
      docTypeName: 'document',
      instruction: 'rewrite',
      path: '{instruction}',
    });
  await assert.rejects(run(), /AGENT_CLEANUP/);
  assert.deepEqual(progress, [
    { phase: 'starting', output: 0, reasoning: 0 },
    { phase: 'thinking', output: 0, reasoning: 3 },
    { phase: 'generating', output: 2, reasoning: 3 },
    { phase: 'cleaning', output: 2, reasoning: 3 },
  ]);
  cleaned = true;
  assert.deepEqual(await run(), { content: 'ok', missingSkill: 'asd-ste100' });
});

test('writing requests survive observer loss, isolate drafts and ignore late completion', async () => {
  const ready = deferred<void>();
  const calls: AbortSignal[] = [];
  const drafts = new WritingDrafts(async (_input, signal, report) => {
    calls.push(signal);
    report({ phase: 'generating', output: 2, reasoning: 0 });
    await ready.promise;
    return { content: 'ok', missingSkill: null };
  });
  const source = { saved: 'original', text: 'draft', mode: 'edit' } as const;
  const start = (key: string) =>
    drafts.start(
      key,
      source,
      {
        workspaceId: 'w',
        docType: 'design',
        instruction: 'revise',
        content: source.text,
      },
      { workspacePath: '/test', projectPath: 'docs', directory: key, path: 'design.md' },
    );
  drafts.subscribe(() => {
    throw new Error('observer');
  });
  let updates = 0;
  const unsubscribe = drafts.subscribe(() => updates++);
  const a = start('a');
  await start('a');
  assert.equal(updates, 2);
  unsubscribe();
  const b = start('b');
  assert.equal(calls.length, 2);
  drafts.stop('a');
  assert.equal(calls[0].aborted, true);
  assert.equal(calls[1].aborted, false);
  ready.resolve();
  await Promise.all([a, b]);
  assert.equal(drafts.getSnapshot().get('a')?.phase, 'stopped');
  const review = drafts.getSnapshot().get('b');
  assert.ok(review?.phase === 'review');
  assert.deepEqual(review.comparison, compareText('draft', 'ok'));
  assert.equal(review.source.saved, 'original');
  await start('b');
  assert.equal(calls.length, 2);
  const c = start('c');
  drafts.close();
  await c;
  assert.equal(calls[2].aborted, true);
  assert.equal(drafts.getSnapshot().size, 0);
  assert.equal(updates, 2);
});

test(
  'progress subscribers share one paginated read and stop at the terminal cursor',
  { timeout: 5000 },
  async (t) => {
    const progress = new AgentProgress();
    t.after(() => progress.close());
    const cursors: number[] = [];
    const done = deferred<void>();
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      cursors.push(request.after);
      return Response.json({
        id: 'job',
        attempt: 1,
        status: 'succeeded',
        terminal: true,
        revision: 2,
        phase: 'succeeded',
        accepted: 1,
        total: 1,
        retryable: false,
        events: [{ seq: request.after + 1, attempt: 1, phase: 'succeeded', step: 0 }],
        result: 'candidate',
        error: null,
      });
    });
    const first: number[] = [];
    const stop = progress.subscribe('workspace', 'job', (value) => {
      if ('job' in value) first.push(value.job.events[0].seq);
    });
    progress.subscribe('workspace', 'job', (value) => {
      if ('job' in value && value.job.events[0].seq === 2) done.resolve();
    });
    await done.promise;
    stop();
    assert.deepEqual(first, [1, 2]);
    assert.deepEqual(cursors, [0, 1]);
  },
);

test(
  'parent disposal aborts the exact published handle and leaves its sibling active',
  { timeout: 5000 },
  async () => {
    const source = { agents: { ...defaults.agents, concurrency: 2 } };
    const runner = new AgentRunner(source);
    let cancel = () => {};
    const executing = deferred<void>();
    const sibling = deferred<typeof output>();
    let disposed = 0;
    const owner: Owner = {
      reserve: (_call, _signal, invalidate) => {
        cancel = invalidate;
        return {
          start: async () => ({
            childId: 'child',
            result: new Promise<never>(() => {}),
            async dispose() {
              disposed++;
            },
          }),
          verify: () => true,
          async dispose() {},
        };
      },
    };
    const first = runner.runOnce(owner, call, {
      ...context(),
      onActivity: (phase) => {
        if (phase === 'executing') executing.resolve();
      },
    });
    const other = runner.runOnce(
      {
        reserve: () => ({
          start: async () => ({ childId: 'sibling', result: sibling.promise, async dispose() {} }),
          verify: () => true,
          async dispose() {},
        }),
      },
      call,
      context(),
    );
    await executing.promise;
    source.agents = { ...defaults.agents, concurrency: 1 };
    assert.equal(runner.available, 0);
    assert.deepEqual((await runner.runOnce(owner, call, context())).outcome, {
      kind: 'failed',
      code: 'BUSY',
    });
    cancel();
    assert.deepEqual((await first).outcome, { kind: 'failed', code: 'AGENT_SCOPE' });
    assert.equal(disposed, 1);
    assert.equal(runner.available, 0);
    sibling.resolve(output);
    assert.equal((await other).outcome.kind, 'completed');
    assert.equal(runner.available, 1);
    await runner.close();
  },
);
const context = () => ({ signal: new AbortController().signal, deadlineMs: Date.now() + 5000 });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const output = { stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] };

test('only completed final text is delivered to the domain parser', async () => {
  const runner = new AgentRunner(1);
  const body = '指标 "示例"\n路径 C:\\docs';
  const record = { sections: [{ title: '指标', body, lines: [3], sources: [1] }], questions: [] };
  const run = (text: string, stopReason = 'completed') =>
    runner.runOnce(
      {
        reserve: () => ({
          start: async () => ({
            childId: 'child',
            result: Promise.resolve({
              stopReason,
              output: [
                { type: 'text', text: text.slice(0, 7) },
                { type: 'reasoning', text: 'private' },
                { type: 'text', text: text.slice(7) },
              ],
            }),
            async dispose() {},
          }),
          verify: () => true,
          async dispose() {},
        }),
      },
      call,
      context(),
    );
  const result = await run(JSON.stringify(record));
  assert.equal(result.outcome.kind, 'completed');
  assert.equal(parseSolutionOutput(JSON.parse(result.outcome.candidate)).sections[0].body, body);
  for (const reason of ['aborted', 'error', 'max-tokens', 'refusal', 'extension']) {
    assert.equal((await run(JSON.stringify(record), reason)).outcome.kind, 'failed');
  }
  for (const value of ['', '  ', 'x'.repeat(262144)])
    assert.equal((await run(value)).outcome.kind, 'failed');
  await runner.close();
});

test('session stop drains starting and shared leases, without cancelling other sessions', async () => {
  const { ctx, workspace, parent, events, providers } = delegationServices();
  providers.set('spawn', {
    inheritsParentContext: false,
    continuable: true,
    capabilities: { agentOptions: true },
  });
  const parents = new WorkspaceParents(ctx);
  const runner = new AgentRunner(2);
  const original = ctx.agents.create;
  const opening = deferred<void>();
  const publish = deferred<void>();
  ctx.agents.create = async (options) => {
    opening.resolve();
    await publish.promise;
    return original(options);
  };
  const owner = parents.owner(workspace, fixtureModels({}));
  const pending = runner.runOnce(owner, call, context());
  await opening.promise;
  const stop = parents.stopSessions(new Set([parent.session.id]));
  publish.resolve();
  await stop;
  assert.equal((await pending).outcome.kind, 'failed');
  assert.deepEqual(events, ['parent', 'release']);
  ctx.agents.create = original;
  function launch(name: string) {
    const started = deferred<void>();
    const childId = brandString<typeof parent.session.id>(name);
    const work = runner.runOnce(
      {
        reserve: (_call, signal, invalidate) =>
          parents.withParent(workspace, signal, invalidate, () => ({
            subagent: {
              parentSessionId: parent.session.id,
              childSessionId: childId,
              mode: 'continuable',
            },
            async start() {
              started.resolve();
              return {
                childId,
                result: new Promise<never>(() => {}),
                async dispose() {
                  events.push(name);
                },
              };
            },
            verify: () => true,
            async dispose() {},
          })),
      },
      call,
      context(),
    );
    return { started: started.promise, work };
  }
  const first = launch('one'),
    second = launch('two');
  await Promise.all([first.started, second.started]);
  await parents.stopSessions(new Set(['unrelated']));
  assert.equal(runner.available, 0);
  await parents.stopSessions(new Set(['one']));
  assert.equal((await first.work).outcome.kind, 'failed');
  assert.deepEqual(events.slice(2), ['parent', 'one']);
  await parents.stopSessions(new Set([parent.session.id, 'two']));
  assert.equal((await second.work).outcome.kind, 'failed');
  assert.deepEqual(events.slice(2), ['parent', 'one', 'two', 'release']);
  await runner.close();
});

test('workspace parents share setup, drain late creation and reject stale or foreign roots', async () => {
  const w = {
    id: brandString<RegisteredWorkspace['id']>('shared'),
    path: process.cwd(),
    title: 'Shared',
    sessionIds: [],
    async attachSession() {
      throw Error('unexpected attach');
    },
  };
  const id = parentId(w);
  assert.notEqual(parentId({ ...w, path: w.path + '/other' }), id);
  assert.notEqual(parentId({ ...w, id: brandString<RegisteredWorkspace['id']>('other') }), id);
  const starting = deferred<AbortSignal>();
  const publish = deferred<void>();
  let creates = 0,
    releases = 0,
    reads = 0;
  let registered = true;
  let foreign = false;
  const ctx: Services = {
    workspaceRegistry: {
      environments: { mainDirectory: () => w.path },
      list: () =>
        registered
          ? [{ ...w, defaultEnvironmentId: brandString<Branded<'EnvironmentId'>>('main') }]
          : [],
    },
    agents: {
      get: () => undefined,
      async create({ signal }) {
        creates++;
        starting.resolve(signal);
        await publish.promise;
        return {
          agent: {
            session: { id, header: { cwd: w.path } },
            ctx: {
              effect() {
                throw Error('unexpected effect');
              },
              tools: {
                restrict() {},
                guard() {
                  return undefined;
                },
              },
            },
          },
          async dispose() {
            releases++;
          },
        };
      },
      async resume() {
        throw Error('unexpected resume');
      },
    },
    sessionPersistence: {
      async stat() {
        reads++;
        return foreign ? { header: { id, cwd: 'elsewhere' } } : undefined;
      },
    },
    sessionTitle: {
      rename() {
        throw Error('unexpected rename');
      },
    },
    subagents: {
      getProvider: () => ({
        inheritsParentContext: false,
        capabilities: { agentOptions: true },
        continuable: true as const,
      }),
      async startActivation() {
        throw Error('unexpected activation');
      },
    },
    effect() {},
    on() {
      throw Error('unexpected listener');
    },
    tools: { get: () => undefined, getAll: () => [] },
  };
  const owner = new WorkspaceParents(ctx).owner(w, fixtureModels({}));
  const runner = new AgentRunner(2);
  const cancel = new AbortController();
  const first = runner.runOnce(owner, call, { ...context(), signal: cancel.signal });
  const second = runner.runOnce(owner, call, context());
  const setup = await starting.promise;
  cancel.abort();
  assert.equal((await first).outcome.kind, 'cancelled');
  assert.equal(setup.aborted, false);
  assert.equal(creates, 1);
  registered = false;
  publish.resolve();
  assert.deepEqual((await second).outcome, { kind: 'failed', code: 'AGENT_PARENT' });
  assert.equal(releases, 1);
  assert.equal(runner.available, 2);
  assert.deepEqual((await runner.runOnce(owner, call, context())).outcome, {
    kind: 'failed',
    code: 'AGENT_PARENT',
  });
  assert.equal(reads, 1);
  registered = foreign = true;
  assert.deepEqual((await runner.runOnce(owner, call, context())).outcome, {
    kind: 'failed',
    code: 'AGENT_PARENT',
  });
  assert.equal(reads, 2);
  assert.equal(creates, 1);
  await runner.close();
});

test('probe startup and rejected activation expose errors only on opt-in receipts', async () => {
  const runner = new AgentRunner();
  for (const stage of ['START', 'EXECUTION']) {
    const owner: Owner = {
      reserve: () => ({
        async start() {
          if (stage === 'START') throw Error('provider not found');
          return {
            childId: 'child',
            result: Promise.reject(Error('upstream disconnected')),
            async dispose() {},
          };
        },
        verify: () => true,
        async dispose() {},
      }),
    };
    const normal = await runner.runOnce(owner, call, context());
    assert.equal(normal.detail, undefined);
    const receipt = await runner.runOnce(owner, { ...call, captureErrors: true }, context());
    assert.deepEqual(receipt.outcome, { kind: 'failed', code: stage + '_FAILED' });
    assert.equal(
      receipt.detail,
      stage === 'START' ? 'provider not found' : 'upstream disconnected',
    );
  }
  await runner.close();
});

test(
  'cancelled startup retains capacity until late handle and scope drain',
  { timeout: 5000 },
  async () => {
    const runner = new AgentRunner(1);
    const entered = deferred<void>(),
      late = deferred<Activation>(),
      drain = deferred<void>();
    const order: string[] = [];
    const owner: Owner = {
      reserve: () => ({
        start: () => {
          entered.resolve();
          return late.promise;
        },
        verify: () => true,
        dispose: async () => {
          order.push('scope');
        },
      }),
    };
    const abort = new AbortController();
    const result = runner.runOnce(owner, call, { ...context(), signal: abort.signal });
    await entered.promise;
    abort.abort();
    assert.deepEqual((await runner.runOnce(owner, call, context())).outcome, {
      kind: 'failed',
      code: 'BUSY',
    });
    late.resolve({
      childId: '1',
      result: Promise.reject(new Error('late')),
      dispose: async () => {
        order.push('activation');
        await drain.promise;
      },
    });
    const closing = runner.close();
    drain.resolve();
    await closing;
    assert.equal((await result).outcome.kind, 'cancelled');
    assert.deepEqual(order, ['activation', 'scope']);
  },
);

test('failed disposal quarantines a slot and timeout does not create another activation', async () => {
  const runner = new AgentRunner(1);
  let starts = 0;
  const owner: Owner = {
    reserve: () => ({
      start: async () => {
        starts++;
        return {
          childId: '1',
          result: Promise.resolve(output),
          dispose: async () => {
            throw new Error();
          },
        };
      },
      verify: () => true,
      dispose: async () => {},
    }),
  };
  assert.deepEqual((await runner.runOnce(owner, call, { ...context(), deadlineMs: 1 })).outcome, {
    kind: 'failed',
    code: 'START_TIMEOUT',
  });
  assert.equal((await runner.runOnce(owner, call, context())).cleanup, 'unknown');
  assert.equal(starts, 1);
  assert.equal(runner.available, 0);
  await assert.rejects(runner.close(), /UNCONFIRMED/);
});

test(
  'real worker: isolated grants, deduplication, manual retry, checkpoint reuse, cancel race',
  { timeout: 25000 },
  () =>
    workerTest(async (worker) => {
      const invoke = async (command: object, scope = sample.scope) =>
        worker.agentJobs({ scope, command }, AbortSignal.timeout(5000));
      const snapshot = async (command: object) => {
        const value = await invoke(command);
        assert.ok(value && typeof value === 'object' && 'job' in value);
        return parseJob(value.job);
      };
      const first = await snapshot(sample.command);
      assert.deepEqual(await snapshot(sample.command), first);
      const id = first.id;
      await assert.rejects(invoke({ ...sample.command, recipe: 'other' }), /CONFLICT/);
      await assert.rejects(invoke({ op: 'get', id, after: 0 }, 'wrong'), /MISSING/);
      const claim = (c: string) => invoke({ op: 'claim', token: c.repeat(64) });
      const finish = (c: string, ok: boolean) =>
        invoke({
          op: 'finish',
          token: c.repeat(64),
          clean: true,
          outcome: ok
            ? { kind: 'completed', candidate: 'answer' }
            : { kind: 'failed', code: 'FAILED', transient: false },
        });
      const grant = await claim('a');
      assert.deepEqual(await claim('a'), grant);
      await claim('b');
      assert.deepEqual(await claim('c'), { kind: 'claim', grant: null });
      await finish('a', true);
      await finish('a', true);
      await assert.rejects(finish('a', false), /CONFLICT/);
      await finish('b', false);
      const failed = await snapshot({ op: 'get', id, after: 1 });
      assert.equal(failed.status, 'failed');
      assert.equal(failed.accepted, 1);
      assert.equal(failed.events[0].seq, 2);
      const retry = { op: 'retry', id, attempt: 1, key: 'retry' };
      assert.equal((await snapshot(retry)).attempt, 2);
      assert.equal((await snapshot(retry)).attempt, 2);
      assert.match(JSON.stringify(await claim('c')), /"step":1/);
      await finish('c', true);
      assert.match(JSON.stringify(await claim('d')), /"reducing":true/);
      assert.equal(
        (await snapshot({ op: 'cancel', id, attempt: 2, key: 'cancel' })).status,
        'cancelling',
      );
      await finish('d', true);
      const end = await snapshot({ op: 'get', id, after: 0 });
      assert.equal(end.status, 'interrupted');
      assert.equal(end.result, null);
      await assert.rejects(invoke({ op: 'renew', token: 'a'.repeat(64) }), /CONFLICT/);
    }),
);

test(
  'registered recipe runs through real Worker and restricted local activation',
  { timeout: 20000 },
  () =>
    workerTest(async (native) => {
      const members: RegisteredWorkspace['sessionIds'][number][] = [];
      const w = {
        id: brandString<RegisteredWorkspace['id']>('w'),
        path: process.cwd(),
        title: 'w',
        sessionIds: members,
        async attachSession(id: (typeof members)[number]) {
          members.push(id);
        },
      };
      let created: Parameters<Services['on']>[1] | undefined;
      type Agent = NonNullable<ReturnType<Services['agents']['get']>>;
      let guard: Parameters<Agent['ctx']['tools']['guard']>[0] | undefined;
      let disposed = 0;
      const draft = { provider: 'main', model: 'same', reasoningEffort: 'medium' };
      const bus = new EventEmitter();
      let simulate = 'success';
      let writingPrompt: string | undefined;
      let waitForProgress = false;
      const received = deferred<void>();
      const cleaningLoop = deferred<void>();
      const releaseLoop = deferred<void>();
      const skills = new PromptSkills();
      const injected: string[] = [];
      let reader: ReturnType<typeof bindTool> | undefined;
      const parent: Agent = {
        session: { id: parentId(w), header: { cwd: w.path } },
        ctx: {
          on(name, listener) {
            bus.on(name, listener);
            return () => {
              bus.off(name, listener);
            };
          },
          effect(setup) {
            const releases = [...setup()];
            return () => {
              for (const release of releases) if (typeof release === 'function') release();
            };
          },
          tools: {
            register(tool) {
              reader = tool;
              return () => {
                reader = undefined;
              };
            },
            restrict({ allow }) {
              assert.deepEqual(allow, []);
            },
            guard(check) {
              guard = check;
            },
          },
        },
      };
      let child: Agent | undefined;
      let live = false;
      let stored = false;
      let resumed = 0;
      let renamed = 0;
      const handle = {
        agent: parent,
        async dispose() {
          live = false;
        },
      };
      const spawnProvider = {
        capabilities: { agentOptions: true },
        inheritsParentContext: false,
        continuable: true as const,
      };
      const ctx: Services = {
        agents: {
          get: (id) => (id === parent.session.id ? (live ? parent : undefined) : child),
          async create({ sessionId, meta }) {
            assert.equal(sessionId, parent.session.id);
            assert.equal(meta.cwd, w.path);
            assert.equal(stored, false);
            stored = live = true;
            return handle;
          },
          async resume({ resumeSessionId }) {
            assert.equal(resumeSessionId, parent.session.id);
            assert.equal(live, false);
            resumed++;
            live = true;
            return handle;
          },
        },
        sessionTitle: {
          rename() {
            renamed++;
          },
        },
        sessionPersistence: {
          async stat(id) {
            return stored ? { header: { id, cwd: w.path } } : undefined;
          },
        },
        tools: {
          get: (name) => (name === 'skill' ? {} : reader),
          getAll: () => [],
        },
        workspaceRegistry: {
          environments: { mainDirectory: () => w.path },
          list: () => [
            { ...w, defaultEnvironmentId: brandString<Branded<'EnvironmentId'>>('main') },
          ],
        },
        on(_event, fn) {
          if (_event === 'agent/disposed') return () => {};
          created = fn;
          return () => {
            created = undefined;
          };
        },
        effect() {},
        subagents: {
          getProvider: () => spawnProvider,
          async startActivation(spec) {
            assert.equal(spec.provider, 'spawn');
            assert.ok(spec.childId && spec.agentOptions);
            assert.equal(spec.parent, parent);
            assert.deepEqual(members, [parent.session.id]);
            child = {
              ...parent,
              inject(message) {
                injected.push(message.source.name);
                assert.match(message.content[0].text, /Reference skill/);
                if (message.source.name !== 'silent')
                  bus.emit('session/event', this.session, { type: 'user/message', data: message });
              },
              session: { id: spec.childId, header: { parentSession: parent.session.id } },
            };
            assert.equal('outputSchema' in spec, false);
            created?.({ agent: child, source: 'startup' });
            if (simulate === 'loop') {
              const publish = (agent: Agent, type: string, text: string) =>
                bus.emit('agent/assistant-stream', {
                  agent,
                  frame: { type: 'chunk', chunk: { type, text } },
                });
              const paragraph = '重复段落'.repeat(256);
              publish(parent, 'reasoning-delta', paragraph.repeat(3));
              publish(child, 'text-delta', paragraph.repeat(3));
              publish(child, 'reasoning-delta', paragraph.repeat(2));
              bus.emit('agent/assistant-stream', { agent: child, frame: { type: 'start' } });
              publish(child, 'reasoning-delta', paragraph.repeat(2));
              assert.equal(spec.signal.aborted, false);
              publish(child, 'reasoning-delta', paragraph);
              assert.equal(spec.signal.aborted, true);
              return {
                childId: spec.childId,
                result: Promise.resolve(output),
                async dispose() {
                  cleaningLoop.resolve();
                  await releaseLoop.promise;
                },
              };
            }
            if (spec.label === 'final-json') {
              const structured = {
                sections: [{ title: 'Title', body: 'Text', lines: [1], sources: [1] }],
                questions: [],
              };
              return {
                childId: spec.childId,
                result: Promise.resolve({
                  ...output,
                  output: [{ type: 'text', text: JSON.stringify(structured) }],
                }),
                async dispose() {
                  disposed++;
                },
              };
            }
            if (writingPrompt === undefined)
              assert.equal(bus.listenerCount('session/event'), disposed === 0 ? 0 : 1);
            const failure = (message: string) => ({
              type: 'turn/end',
              data: { reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message } } },
            });
            if (simulate === 'model')
              bus.emit('session/event', child.session, failure(upstream404));
            if (simulate === 'agent')
              bus.emit('agent/error', { agent: child, error: new Error('agent broke') });
            bus.emit('session/event', parent.session, failure('wrong session'));
            bus.emit('agent/error', { agent: parent, error: new Error('wrong agent') });
            assert.equal(guard?.({ agent: child, name: 'shell' }), 'AGENT_TOOL_DENIED');
            assert.equal(spec.delivery, 'caller');
            if (writingPrompt !== undefined) {
              writingPrompt = spec.prompt[0].text;
              assert.doesNotMatch(writingPrompt, /# Draft/);
              const path = writingPrompt.match(/draft\/[^/]+\/design\.md/)?.[0];
              assert.ok(path && reader && child);
              assert.equal(
                guard?.({ agent: child, name: reader.name, definition: reader }),
                undefined,
              );
              assert.equal(
                guard?.({ agent: child, name: reader.name, definition: {} }),
                'AGENT_TOOL_DENIED',
              );
              assert.equal(guard?.({ agent: child, name: reader.name }), 'AGENT_TOOL_DENIED');
              const exec = { agent: child, signal: spec.signal };
              await assert.rejects(reader.execute({ paths: [path] }, { ...exec, agent: parent }));
              await assert.rejects(reader.execute({ paths: ['../AGENTS.md'] }, exec));
              assert.match(await reader.execute({ paths: [path] }, exec), /draft/i);
              if (waitForProgress) {
                const publish = (agent: Agent, frame: object) =>
                  bus.emit('agent/assistant-stream', { agent, frame });
                publish(child, { type: 'start' });
                publish(parent, {
                  type: 'chunk',
                  chunk: { type: 'text-delta', text: 'other session' },
                });
                publish(child, {
                  type: 'chunk',
                  chunk: { type: 'reasoning-delta', text: 'private' },
                });
                publish(child, { type: 'chunk', chunk: { type: 'text-delta', text: 'o' } });
                publish(child, { type: 'chunk', chunk: { type: 'text-delta', text: 'k' } });
                // The HTTP client must see the first output while activation is still pending.
                await received.promise;
              }
              assert.equal(guard?.({ agent: child, name: 'skill' }), 'AGENT_TOOL_DENIED');
              assert.equal(spec.agentOptions.provider, 'custom');
            } else if (disposed > 0) {
              assert.deepEqual(spec.agentOptions, draft);
              assert.match(spec.prompt[0].text, /DEV_DOC_OK/);
            } else
              assert.deepEqual(spec.agentOptions, {
                provider: 'custom',
                model: 'same',
                reasoningEffort: 'high',
              });
            return {
              childId: spec.childId,
              result: Promise.resolve(
                simulate === 'success' ? output : { stopReason: 'error', output: [] },
              ),
              async dispose() {
                disposed++;
              },
            };
          },
        },
      };
      const recipe: Recipe = {
        maxRuns: 1,
        plan: (_w, ref) => ({ inputs: [ref], reduce: false }),
        prepare: () => ({ ...call, access: { nativeTools: false } }),
        accept: (_w, _g, candidate) => candidate === 'ok',
      };
      let settled = deferred<void>();
      const supervisor = new Supervisor(
        ctx,
        {
          async agentJobs(body, signal) {
            const value = await native.agentJobs(body, signal);
            if (JSON.stringify(body).includes('"op":"finish"')) settled.resolve();
            return value;
          },
        },
        new AgentRunner(),
        new Map([['fixture.v1', recipe]]),
        fixtureModels({
          subagentModel: { provider: 'custom', model: 'same', reasoningEffort: 'high' },
        }),
      );
      try {
        const signal = AbortSignal.timeout(10000);
        const cmd = {
          operation: 'startAgentJob' as const,
          workspaceId: w.id,
          key: 'key',
          inputRef: 'revision',
          recipe: 'fixture.v1',
        };
        assert.throws(() => parseCommand({ ...cmd, prompt: 'untrusted' }));
        assert.throws(() => parseCommand({ ...cmd, sessionId: 'foreground' }));
        await assert.rejects(
          agentOperation(native, supervisor, w, { ...cmd, recipe: 'missing' }, signal),
          /UNAVAILABLE/,
        );
        const job = parseJob(await agentOperation(native, supervisor, w, cmd, signal));
        await settled.promise;
        const end = parseJob(
          await agentOperation(
            native,
            supervisor,
            w,
            { operation: 'getAgentJob', workspaceId: w.id, id: job.id, after: 0 },
            signal,
          ),
        );
        assert.equal(end.status, 'succeeded');
        assert.equal(end.result, 'ok');
        assert.equal(disposed, 1);
        assert.equal(created, undefined);

        // Use a real HTTP stream, the same supervisor, and a draft that differs from saved settings.
        const server = createServer(async (req, res) => {
          try {
            let body = '';
            for await (const chunk of req) body += chunk;
            const input = parseCommand(JSON.parse(body));
            if (input.operation === 'optimizeWriting') {
              assert.equal(req.headers.accept, 'application/x-ndjson');
              return await streamProposal(res, signal, (report) =>
                optimizeWriting(
                  { supervisor, skills, workspace: w, signal, executionMs: 5000, report },
                  input,
                ),
              );
            }
            assert.equal(input.operation, 'testSubagent');
            await probe(res, supervisor, w, input, signal);
          } catch {
            res.writeHead(409).end(JSON.stringify({ error: 'AGENT_TEST_PARENT' }));
          }
        });
        const original = globalThis.fetch;
        try {
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          const address = server.address();
          assert.ok(address && typeof address === 'object');
          globalThis.fetch = (url, init) => {
            assert.equal(url, '/dev-doc/api');
            return original('http://127.0.0.1:' + address.port + url, init);
          };
          const input = { workspaceId: 'w', selection: draft };
          const events: ProbeEvent[] = [];
          for await (const event of testSubagent(input, signal)) events.push(event);
          assert.deepEqual(
            events.map((e) => e.phase),
            ['starting', 'executing', 'cleaning', 'completed'],
          );
          assert.ok(events.every((e, i) => i === 0 || e.elapsedMs >= events[i - 1].elapsedMs));
          assert.deepEqual(events[3], {
            phase: 'completed',
            elapsedMs: events[3].elapsedMs,
            reply: 'ok',
          });
          assert.equal(live, false);
          assert.equal(renamed, 1);
          assert.equal(resumed, 1);
          assert.throws(() =>
            parseCommand({ operation: 'testSubagent', ...input, sessionId: 'other' }),
          );
          const invalid = { ...input, selection: { ...draft, reasoningEffort: 'unknown' } };
          const failures = [];
          for await (const event of testSubagent(invalid, signal)) failures.push(event);
          const failure = failures.at(-1);
          assert.ok(failure?.phase === 'failed');
          assert.equal(failure.code, 'AGENT_MODEL_UNAVAILABLE');
          assert.equal(disposed, 2, 'Only the valid draft triggered one extra activation');
          for (const mode of ['model', 'agent', 'missing']) {
            simulate = mode;
            const stream: ProbeEvent[] = [];
            for await (const record of testSubagent(input, signal)) stream.push(record);
            const result = stream.at(-1);
            assert.ok(result?.phase === 'failed');
            assert.equal(result.code, 'MODEL_FAILED');
            assert.equal(
              result.detail,
              mode === 'model'
                ? 'PI_AI_ERROR\n' + upstream404
                : mode === 'agent'
                  ? 'agent broke'
                  : undefined,
            );
            assert.equal(bus.eventNames().length, 0);
          }
          assert.equal(disposed, 5);
          const structured = await supervisor.runOnce(
            w,
            {
              ...call,
              access: { nativeTools: false },
              label: 'final-json',
            },
            context(),
          );
          assert.equal(structured.outcome.kind, 'completed');
          assert.equal(
            parseSolutionOutput(JSON.parse(structured.outcome.candidate)).sections[0].body,
            'Text',
          );
          assert.equal(disposed, 6);
          assert.equal(created, undefined);
          simulate = 'success';
          writingPrompt = '';
          let release = async () => {};
          const summary = (name: string) => ({
            name,
            invocation: { userInvocable: name !== 'private' },
          });
          skills.attach({
            effect(setup) {
              release = setup();
            },
            skills: {
              list: async () => [summary('asd-ste100'), summary('private')],
              get: async (name, { cwd }) => {
                assert.equal(cwd, w.path);
                if (name === 'missing') return undefined;
                return { ...summary(name), content: 'Reference skill' };
              },
            },
          });
          assert.deepEqual(await skills.list(w.path, signal), ['asd-ste100']);
          await assert.rejects(skills.preview(w.path, 'private', signal), /SKILL_UNAVAILABLE/);
          const refine = (skill?: string | null) =>
            optimizeWriting(
              {
                supervisor,
                skills,
                workspace: w,
                signal,
                executionMs: 5000,
                prompts:
                  skill === undefined
                    ? undefined
                    : { writing: { template: 'Rewrite {path} / {instruction}', skill } },
              },
              {
                workspaceId: 'w',
                docType: 'design',
                content: '# Draft {instruction}',
                instruction: '检查边界',
              },
            );
          assert.deepEqual(await refine(), { content: 'ok', missingSkill: null });
          assert.match(writingPrompt, /Bound skill: asd-ste100/);
          assert.match(writingPrompt, /technical design/);
          assert.deepEqual(await refine(null), { content: 'ok', missingSkill: null });
          assert.match(writingPrompt, /^Rewrite draft\/[^/]+\/design.md \/ 检查边界$/);
          for (const name of ['missing', 'private', 'silent']) {
            assert.deepEqual(await refine(name), { content: 'ok', missingSkill: name });
          }
          assert.deepEqual(injected, ['asd-ste100', 'silent']);
          const writing = {
            workspaceId: w.id,
            docType: 'design',
            content: 'draft',
            instruction: '',
          } as const;
          const initial: AgentActivity[] = [];
          await requestWriting(writing, signal, (activity) => initial.push(activity));
          const addressBeforeOutput = initial.find((event) => event.phase === 'waiting')?.subagent;
          assert.deepEqual(addressBeforeOutput, {
            parentSessionId: parent.session.id,
            childSessionId: child?.session.id,
            mode: 'continuable',
          });
          waitForProgress = true;
          const progress: AgentActivity[] = [];
          const revised = await requestWriting(writing, signal, (activity) => {
            progress.push(activity);
            if (activity.phase === 'generating') received.resolve();
          });
          assert.deepEqual(revised, { content: 'ok', missingSkill: null });
          assert.deepEqual(progress.slice(0, 4), [
            { phase: 'starting', output: 0, reasoning: 0 },
            { phase: 'waiting', output: 0, reasoning: 0 },
            { phase: 'thinking', output: 0, reasoning: 7 },
            { phase: 'generating', output: 1, reasoning: 7 },
          ]);
          assert.deepEqual(progress.at(-1), {
            phase: 'cleaning',
            output: 2,
            reasoning: 7,
            subagent: {
              parentSessionId: parent.session.id,
              childSessionId: child?.session.id,
              mode: 'continuable',
            },
          });
          assert.equal(progress.filter((e) => e.phase === 'waiting').length, 1);
          assert.notEqual(addressBeforeOutput?.childSessionId, child?.session.id);
          assert.equal(bus.eventNames().length, 0);
          simulate = 'loop';
          let finished = false;
          const stopped = supervisor
            .runOnce(w, { ...call, access: { nativeTools: false } }, context())
            .then((receipt) => {
              finished = true;
              return receipt;
            });
          try {
            await Promise.race([cleaningLoop.promise, stopped]);
            assert.equal(finished, false);
          } finally {
            releaseLoop.resolve();
          }
          assert.deepEqual((await stopped).outcome, { kind: 'failed', code: 'REASONING_LOOP' });
          await assert.rejects(refine(null), /REASONING_LOOP/);
          const probeEvents: ProbeEvent[] = [];
          for await (const event of testSubagent(input, signal)) probeEvents.push(event);
          const terminal = probeEvents.at(-1);
          assert.ok(terminal?.phase === 'failed');
          assert.equal(terminal.code, 'REASONING_LOOP');
          assert.equal(terminal.detail, undefined);
          assert.equal(bus.eventNames().length, 0);
          assert.equal(live, false);
          await release();
          await assert.rejects(skills.list(w.path, signal), /SKILL_CATALOG/);
        } finally {
          globalThis.fetch = original;
          server.close();
          server.closeAllConnections();
        }

        // A durable recipe has neither a prompt catalog entry nor a model observer.
        settled = deferred<void>();
        const looping = parseJob(
          await agentOperation(native, supervisor, w, { ...cmd, key: 'loop' }, signal),
        );
        await settled.promise;
        const failed = parseJob(
          await agentOperation(
            native,
            supervisor,
            w,
            { operation: 'getAgentJob', workspaceId: w.id, id: looping.id, after: 0 },
            signal,
          ),
        );
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error, 'REASONING_LOOP');
        assert.equal(failed.result, null);
        assert.equal(bus.eventNames().length, 0);
        assert.equal(live, false);
      } finally {
        await supervisor.close();
      }
    }),
);
