import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { bindSkill } from '../src/host/execution/skillResources';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { SessionId } from '../src/shared/dsh-identity';
import { AgentModels } from '../src/host/execution/models';
import {
  createScopedDelegationProvider,
  type DelegationSession,
} from '../src/host/delegation/bridge';
import { type Agent, type Services } from '../src/host/execution/activation';
import { Supervisor } from '../src/host/execution/supervisor';
import { runPrompt } from '../src/host/execution/prompt';
import { SkillStore } from '../src/host/skills/store';
import { SkillManager } from '../src/host/skills/manager';
import { PromptSkills } from '../src/host/execution/skills';
import { type bindTool, defineTool } from '../src/host/execution/tools';
import { documents, type Reader } from '../src/host/execution/resources';
import { AgentRunner, type CallExecutor } from '../src/host/execution/runner';
import { agentErrors, runErrors } from '../src/shared/errors/agent';
import { answer, delegationServices, provider, gate } from './support/delegation';
import type { HostConfig } from '../src/shared/settings';
import type { PromptPermissions } from '../src/host/execution/promptExecutor';

const context = () => ({ signal: AbortSignal.timeout(5000), deadlineMs: Date.now() + 5000 });
const base = { prompt: 'Read the reference.', label: 'test', tools: [] };
const grant = { readers: ['devdoc_read'], skill: 'asd-ste100' };

function fixture(t: TestContext, config: Pick<HostConfig, 'promptExecutions' | 'prompts'> = {}) {
  const f = delegationServices();
  const skills = new PromptSkills();
  skills.attach({
    effect(setup) {
      t.after(setup());
    },
    skills: {
      list: async () => [{ name: 'asd-ste100', invocation: { userInvocable: true } }],
      get: async (name) => ({
        name,
        content: 'Private instructions',
        invocation: { userInvocable: true },
      }),
    },
  });
  const models = new AgentModels({});
  models.options = async () => ({ provider: 'p', model: 'm', reasoningEffort: undefined });
  const runner = new AgentRunner(2);
  const supervisor = new Supervisor(
    f.ctx,
    { agentJobs: async () => assert.fail('no job') },
    runner,
    new Map(),
    models,
    config,
  );
  t.after(() => supervisor.close());
  const adapter = supervisor.delegations.scoped('codex', grant);
  const sessions: DelegationSession[] = [];
  let serial = 0;
  const start = (
    work: (session: DelegationSession, prompt: string) => Promise<typeof answer>,
    agentOptions = false,
    taskEnvironment = false,
  ) => {
    const backend = createScopedDelegationProvider(
      'codex',
      async (req, session) => {
        assert.ok(session);
        assert.doesNotMatch(JSON.stringify(req.prompt), /Private instructions|secret draft/);
        sessions.push(session);
        const block = req.prompt[0];
        assert.ok(
          block && typeof block === 'object' && 'text' in block && typeof block.text === 'string',
        );
        return {
          id: brandString<SessionId>('external-' + ++serial),
          result: work(session, block.text),
          async dispose() {},
        };
      },
      { agentOptions, taskEnvironment },
    );
    f.providers.set('codex', backend);
    f.ctx.subagents.startActivation = async (spec) => {
      f.specs.push(spec);
      const { id, ...child } = await backend.start(spec);
      return { ...child, childId: id };
    };
  };
  return { ...f, skills, runner, supervisor, adapter, start, sessions };
}

function local(
  f: ReturnType<typeof fixture>,
  confirm: boolean,
  checkTools?: (guard: (name: string) => string | undefined) => void,
) {
  const { ctx, parent } = f;
  f.providers.set('spawn', {
    inheritsParentContext: false,
    capabilities: { agentOptions: true },
    continuable: true as const,
  });
  let child: Agent | undefined;
  let created: Parameters<Services['on']>[1] | undefined;
  const get = ctx.agents.get;
  ctx.agents.get = (id) => (child?.session.id === id ? child : get(id));
  const on = ctx.on;
  ctx.on = (event, fn, options) => {
    if (event !== 'agent/created') return on(event, fn, options);
    created = fn;
    return () => {
      created = undefined;
    };
  };
  const bus = new EventEmitter();
  let tool: ReturnType<typeof bindTool> | undefined;
  ctx.tools.get = (name) => (name === 'skill' ? {} : tool);
  ctx.subagents.startActivation = async (spec) => {
    const id = spec.childId;
    assert.ok(id);
    const agent: Agent = {
      session: { id, header: { parentSession: parent.session.id } },
      inject(message) {
        assert.match(message.content[0].text, /Private instructions/);
        if (confirm)
          bus.emit('session/event', this.session, { type: 'user/message', data: message });
      },
      ctx: {
        on(event, listener) {
          bus.on(event, listener);
          return () => {
            bus.off(event, listener);
          };
        },
        tools: {
          register(t) {
            tool = t;
            return () => {
              tool = undefined;
            };
          },
          restrict() {},
          guard(check) {
            checkTools?.((name) => check({ agent, name }));
          },
        },
        effect(setup) {
          const releases = [...setup()];
          return () => {
            for (const release of releases) if (typeof release === 'function') release();
          };
        },
      },
    };
    child = agent;
    created?.({ agent, source: 'startup' });
    const invocation = { agent, signal: spec.signal };
    if (JSON.stringify(spec.prompt).includes('draft/ref')) {
      assert.ok(tool);
      assert.equal(await tool.execute({ paths: ['draft/ref'] }, invocation), 'secret draft');
    }
    if (JSON.stringify(spec.prompt).includes('skill://asd-ste100/SKILL.md')) {
      assert.ok(tool);
      assert.doesNotMatch(JSON.stringify(spec.prompt), /Private instructions/);
      assert.match(
        await tool.execute({ paths: ['skill://asd-ste100/SKILL.md'] }, invocation),
        /Private instructions/,
      );
    }
    bus.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'answer' } },
    });
    bus.emit('session/event', agent.session, {
      type: 'assistant/message',
      data: { usage: { totalTokens: 12 } },
    });
    return { childId: id, result: Promise.resolve(answer), async dispose() {} };
  };
  return f.supervisor;
}

const permissions: PromptPermissions = {
  writing: {
    providers: ['codex'],
    fields: ['path', 'instruction', 'docTypeName'],
    readers: ['devdoc_read'],
    skills: ['asd-ste100'],
  },
};
const variables = { instruction: 'test', docTypeName: 'test' };

test('local tasks inherit DSH tools by default and switches apply to a single activation', async (t) => {
  const f = fixture(t);
  const calls: (string | undefined)[][] = [];
  local(f, true, (guard) => {
    calls.push(['bash', 'skill', 'mcp__test', 'custom'].map(guard));
  });
  const executor = f.supervisor.promptExecutor(f.skills, permissions);
  for (const access of [
    undefined,
    { shell: false, skills: false, denyTools: ['custom'] },
    { mcp: false },
    undefined,
  ]) {
    const reply = await executor.run('writing', variables, {
      ...context(),
      workspace: f.workspace,
      executionMs: 5000,
      label: 'test',
      access,
      documents: documents(new Map([['draft/ref', 'secret draft']])),
    });
    assert.equal(reply.missingSkill, null);
  }
  const deny = 'AGENT_TOOL_DENIED';
  const open = [undefined, undefined, undefined, undefined];
  assert.deepEqual(calls, [
    open,
    [deny, deny, undefined, deny],
    [undefined, undefined, deny, undefined],
    open,
  ]);
});

test('shared skills expose a location, virtual skills read approved resources on demand', async () => {
  const root = resolve('tests/fixtures');
  const path = resolve(root, 'SKILL.md');
  const signal = context().signal;
  let loads = 0;
  const location = {
    provider: 'test',
    path,
    resourceBase: { kind: 'directory' as const, path: root },
    async load() {
      loads++;
      return 'Private instructions';
    },
  };
  const docs = documents(new Map([['draft/test.md', 'Private draft']]));
  const shared = bindSkill(docs.reader, 'fixture', location, true, false);
  assert.ok(shared.hint.includes(JSON.stringify(path)));
  assert.doesNotMatch(shared.hint, /Private instructions/);
  assert.equal(loads, 0);
  const virtual = bindSkill(docs.reader, 'fixture', location, false, true);
  assert.ok(!virtual.hint.includes(JSON.stringify(path)));
  const prefix = 'skill://fixture/';
  const read = (value: string) => virtual.reader.read([prefix + value], signal);
  await assert.rejects(read('agent-contract.json'));
  assert.match(await read('SKILL.md'), /Private instructions/);
  assert.ok(virtual.loaded());
  assert.equal(loads, 1);
  assert.ok(JSON.parse(await read('agent-contract.json')));
  await assert.rejects(read('../execution.test.ts'));
  await assert.rejects(read('C:/unrelated.txt'));
  await assert.rejects(virtual.reader.read(['skill://different/SKILL.md'], signal));
  assert.equal(docs.complete(), false);
  const remote = bindSkill(
    docs.reader,
    'fixture',
    { ...location, path: undefined, resourceBase: { kind: 'opaque', description: 'registry' } },
    false,
    true,
    async (source, file) => {
      assert.equal(source.provider, 'test');
      assert.equal(file, 'references/example.md');
      return 'sample';
    },
  );
  assert.match(
    await remote.reader.read([prefix + 'SKILL.md', prefix + 'references/example.md'], signal),
    /sample/,
  );
});

test('a mandatory skill needs a real read even when the task document is complete', async (t) => {
  const f = fixture(t, {
    promptExecutions: { writing: { mode: 'delegation', provider: 'codex' } },
  });
  f.start(async (session) => {
    assert.equal(session.skill, undefined);
    await session.invoke('devdoc_read', { paths: ['draft/ref'] });
    return answer;
  });
  const executor = f.supervisor.promptExecutor(f.skills, permissions);
  await assert.rejects(
    executor.run('writing', variables, {
      ...context(),
      workspace: f.workspace,
      executionMs: 5000,
      label: 'test',
      requireSkill: true,
      documents: documents(new Map([['draft/ref', 'secret draft']])),
    }),
    { code: agentErrors.skillUnavailable },
  );
});

test('a text-only delegation needs no reader and cannot drop explicit limits or resources', async (t) => {
  const f = fixture(t, {
    prompts: { writing: { template: 'Do {instruction} for {docTypeName}', skill: null } },
    promptExecutions: { writing: { mode: 'delegation', provider: 'codex' } },
  });
  const executor = f.supervisor.promptExecutor(f.skills);
  const request = { workspace: f.workspace, ...context(), label: 'test', executionMs: 5000 };
  for (const options of [
    { requireDocumentRead: true },
    { requireDocumentRead: true, documents: documents(new Map()) },
    { access: { shell: false } },
    { readers: [documents(new Map()).reader] },
  ]) {
    await assert.rejects(executor.run('writing', variables, { ...request, ...options }), {
      code: runErrors.policyDenied,
    });
  }
  assert.equal(f.specs.length, 0);
  assert.deepEqual(await executor.run('writing', variables, request), {
    content: 'answer',
    missingSkill: null,
  });
  assert.equal(f.specs.length, 1);
  assert.match(JSON.stringify(f.specs[0].prompt), /Do test for test/);
});

test('native links and optional snapshot receipts work the same on both routes', async (t) => {
  const config: Pick<HostConfig, 'prompts' | 'promptExecutions'> = {
    prompts: { writing: { template: 'Edit {path} per {instruction}', skill: null } },
  };
  const f = fixture(t, config);
  const executor = f.supervisor.promptExecutor(f.skills);
  const path = 'D:/docs/source.md';
  const check = async () => {
    const request = { workspace: f.workspace, ...context(), label: 'test', executionMs: 5000 };
    await assert.rejects(executor.run('writing', variables, request), {
      code: runErrors.policyDenied,
    });
    assert.equal(
      (await executor.run('writing', { ...variables, path }, request)).content,
      'answer',
    );
    const snapshot = () => documents(new Map([['docs/a.md', 'secret draft']]));
    const draft = snapshot();
    assert.equal(
      (await executor.run('writing', variables, { ...request, documents: draft })).content,
      'answer',
    );
    assert.equal(draft.complete(), false);
    await assert.rejects(
      executor.run('writing', variables, {
        ...request,
        documents: snapshot(),
        requireDocumentRead: true,
      }),
      { code: runErrors.invalidOutput },
    );
  };
  local(f, true);
  await check();
  config.promptExecutions = { writing: { mode: 'delegation', provider: 'codex' } };
  f.start(async (session, prompt) => {
    assert.deepEqual(
      session.tools.map((tool) => tool.name),
      prompt.includes(path) ? [] : ['devdoc_read'],
    );
    return answer;
  });
  await check();
});

test('managed skill adapters receive a single launch without widening task access', async (t) => {
  const f = fixture(t, {
    prompts: { writing: { template: 'Do {instruction}', skill: 'asd-ste100' } },
    promptExecutions: { writing: { mode: 'delegation', provider: 'codex' } },
  });
  const store = new SkillStore(
    async () => ({ kind: 'skillSettings', conflict: false, document: null, revision: 0 }),
    undefined,
  );
  f.skills.manage(
    new SkillManager(
      store,
      async () => [],
      async () => undefined,
    ),
    () => f.workspace,
  );
  const run = () =>
    f.supervisor.promptExecutor(f.skills).run('writing', variables, {
      workspace: f.workspace,
      ...context(),
      label: 'test',
      executionMs: 5000,
      requireSkill: true,
      access: { reads: false, shell: false, sharedSkillPaths: false },
    });
  f.start(async () => answer, false, true);
  await assert.rejects(run(), { code: agentErrors.skillUnavailable });
  f.start(
    async (session) => {
      assert.equal(session.access?.reads, false);
      assert.equal(session.access?.shell, false);
      assert.equal(session.skill, undefined);
      assert.ok(session.task);
      assert.deepEqual(Object.keys(session.task).sort(), ['launch', 'name']);
      await session.task.launch(undefined, false);
      await assert.rejects(session.task.launch());
      return answer;
    },
    false,
    true,
  );
  assert.deepEqual(await run(), { content: 'answer', missingSkill: null });
  const previous = f.sessions.at(-1)?.task;
  assert.ok(previous);
  await assert.rejects(previous.launch());
});

test('a Skill can be verified independently of any document snapshot', async (t) => {
  const f = fixture(t, {
    prompts: { writing: { template: 'Do {instruction}', skill: 'asd-ste100' } },
    promptExecutions: { writing: { mode: 'delegation', provider: 'codex' } },
  });
  f.start(async (session) => {
    await assert.rejects(session.invoke('devdoc_read', { paths: ['unknown.md'] }));
    assert.match(
      await session.invoke('devdoc_read', { paths: ['skill://asd-ste100/SKILL.md'] }),
      /Private instructions/,
    );
    return answer;
  });
  const result = await f.supervisor.promptExecutor(f.skills).run('writing', variables, {
    workspace: f.workspace,
    ...context(),
    label: 'test',
    executionMs: 5000,
    requireSkill: true,
  });
  assert.deepEqual(result, { content: 'answer', missingSkill: null });
});

test('the caller selects an index among multiple URIs with or without a snapshot', async (t) => {
  const f = fixture(t, {
    prompts: { solution: { template: 'Read {documents} using {index}' } },
    promptExecutions: { solution: { mode: 'delegation', provider: 'codex' } },
  });
  const file = 'viking://resources/team/spec.md';
  const index = 'viking://resources/project/refs.md';
  const fields = { head: 'abc', roots: '[]', index };
  const executor = f.supervisor.promptExecutor(f.skills);
  const request = { workspace: f.workspace, ...context(), label: 'test', executionMs: 5000 };
  f.start(async (session, prompt) => {
    assert.equal(prompt, 'Read ' + JSON.stringify([file]) + ' using ' + index);
    if (session.tools.length) await session.invoke('devdoc_read', { paths: [file] });
    return answer;
  });
  assert.equal(
    (await executor.run('solution', { ...fields, documents: [file] }, request)).content,
    'answer',
  );
  const snapshot = documents(
    new Map([
      [file, 'private file'],
      [index, 'private index'],
    ]),
  );
  await assert.rejects(
    executor.run('solution', fields, {
      ...request,
      documents: snapshot,
      requireDocumentRead: true,
    }),
    { code: runErrors.invalidOutput },
  );
  assert.equal(snapshot.complete(), false);
});

test('one prompt executor runs identical requests against the per-prompt selection only', async (t) => {
  const config: HostConfig = {
    requestTimeoutMs: 10000,
    startupTimeoutMs: 10000,
    delegationProvider: 'acp',
    promptExecutions: { solution: { mode: 'delegation', provider: 'acp' } },
  };
  const f = fixture(t, config);
  const executor = f.supervisor.promptExecutor(f.skills, permissions);
  const call = async () => {
    const draft = documents(new Map([['draft/ref', 'secret draft']]));
    const counts: (number | undefined)[] = [];
    const outputs: number[] = [];
    const reply = await executor.run('writing', variables, {
      workspace: f.workspace,
      ...context(),
      label: 'same',
      executionMs: 5000,
      requireSkill: true,
      requireDocumentRead: true,
      documents: draft,
      onUsage: (n) => counts.push(n),
      report: (e) => {
        if (e.phase === 'generating') outputs.push(e.output);
      },
    });
    assert.equal(draft.complete(), true);
    assert.deepEqual(counts, [12]);
    assert.equal(outputs.at(-1), 6);
    assert.deepEqual(reply, { content: 'answer', missingSkill: null });
  };
  local(f, true);
  await call();
  assert.equal(f.sessions.length, 0);
  config.promptExecutions = { writing: { mode: 'delegation', provider: 'codex' } };
  f.start(async (session, prompt) => {
    assert.equal(session.skill, undefined);
    assert.doesNotMatch(prompt, /secret draft/);
    assert.match(prompt, /draft\/ref/);
    assert.match(
      await session.invoke('devdoc_read', { paths: ['skill://asd-ste100/SKILL.md'] }),
      /Private instructions/,
    );
    assert.equal(await session.invoke('devdoc_read', { paths: ['draft/ref'] }), 'secret draft');
    session.model('generating', 2);
    session.model('generating', 4);
    session.usage(12);
    return answer;
  });
  await call();
  assert.equal(f.sessions.length, 1);
  assert.equal(f.specs.at(-1)?.provider, 'codex');
  assert.equal(f.runner.available, 2);
});

test('a saved mode cannot override explicit limits, downgrade to plain text or switch backends', async (t) => {
  const config: Pick<HostConfig, 'prompts' | 'promptExecutions'> = {
    promptExecutions: { writing: { mode: 'delegation', provider: 'codex' } },
  };
  const f = fixture(t, config);
  const run = (policy?: PromptPermissions) =>
    f.supervisor.promptExecutor(f.skills, policy).run('writing', variables, {
      workspace: f.workspace,
      ...context(),
      label: 'test',
      executionMs: 5000,
      documents: documents(new Map([['draft/ref', 'secret draft']])),
    });
  const denied = { code: runErrors.policyDenied };
  await assert.rejects(run(permissions), denied);
  f.start(async () => assert.fail('must not submit'));
  assert.equal(f.supervisor.delegations.providers()[0].scoped, true);
  await assert.rejects(run({ writing: { providers: [] } }), denied);
  for (const key of ['providers', 'fields', 'readers', 'skills'] as const) {
    await assert.rejects(run({ writing: { ...permissions.writing!, [key]: [] } }), denied);
  }
  config.prompts = {
    writing: { template: 'Unexpected {path} {instruction} {docTypeName} {other}' },
  };
  await assert.rejects(run(permissions), denied);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.specs, []);
  delete config.prompts;
  f.start(async (session) => {
    assert.equal(session.access, undefined);
    assert.equal(await session.invoke('devdoc_read', { paths: ['draft/ref'] }), 'secret draft');
    return answer;
  });
  assert.equal((await run()).content, 'answer');
});

test('a bound snapshot owns document paths and accepts a task-specific index URI', async (t) => {
  const f = fixture(t, {
    promptExecutions: { applicableRules: { mode: 'delegation', provider: 'codex' } },
  });
  const index = 'viking://resources/team/engineering/catalog.json';
  const file = 'docs/project/需求文档.md';
  const records = new Map([
    [file, 'private body'],
    [index, 'private index'],
  ]);
  const snapshot = documents(records);
  records.set(file, 'new text');
  const executor = f.supervisor.promptExecutor(f.skills, {
    applicableRules: {
      providers: ['codex'],
      fields: ['documents', 'entries', 'references'],
      readers: ['devdoc_read'],
    },
  });
  const request = {
    workspace: f.workspace,
    ...context(),
    label: 'check',
    executionMs: 5000,
    documents: snapshot,
    requireDocumentRead: true,
  };
  const metadata = { entries: '["projects/demo"]' };
  f.start(async (session, prompt) => {
    assert.ok(prompt.includes(JSON.stringify([file])));
    assert.ok(prompt.includes(index));
    assert.doesNotMatch(prompt, /private body|private index|new text/);
    assert.equal(
      await session.invoke('devdoc_read', { paths: [file, index] }),
      'private body\n\nprivate index',
    );
    return answer;
  });
  for (const supplied of [
    { documents: ['not-in-snapshot.md'] },
    { references: 'private index' },
    { content: 'raw' },
  ]) {
    await assert.rejects(executor.run('applicableRules', { ...metadata, ...supplied }, request), {
      code: runErrors.policyDenied,
    });
  }
  for (const path of [
    '../docs/a.md',
    'D:/hidden.md',
    'viking://resources/other/a.md',
    'line\nbreak',
  ]) {
    await assert.rejects(
      executor.run('applicableRules', metadata, {
        ...request,
        documents: documents(
          new Map([
            [path, 'secret'],
            [index, 'index'],
          ]),
        ),
      }),
      { code: runErrors.policyDenied },
    );
  }
  assert.equal(f.specs.length, 0);
  assert.deepEqual(await executor.run('applicableRules', metadata, request), {
    content: 'answer',
    missingSkill: null,
  });
  assert.equal(snapshot.complete(), true);
  await assert.rejects(executor.run('applicableRules', metadata, request), {
    code: runErrors.policyDenied,
  });
  assert.equal(f.specs.length, 1);
});

test('a candidate cannot bypass a required read or substitute a body for a local link', async (t) => {
  const f = fixture(t, {
    promptExecutions: { writing: { mode: 'delegation', provider: 'codex' } },
  });
  const executor = f.supervisor.promptExecutor(f.skills, permissions);
  const request = {
    workspace: f.workspace,
    ...context(),
    label: 'test',
    executionMs: 5000,
    requireDocumentRead: true,
    documents: documents(new Map([['draft/ref', 'hidden']])),
  };
  f.start(async () => answer);
  const forged = { ...variables, path: 'hidden' };
  await assert.rejects(executor.run('writing', forged, request), { code: runErrors.policyDenied });
  assert.equal(f.specs.length, 0);
  await assert.rejects(executor.run('writing', variables, request), {
    code: runErrors.invalidOutput,
  });
  assert.equal(request.documents.complete(), false);
});

for (const mode of ['spawn', 'scoped'] as const) {
  for (const confirm of [true, false])
    test(
      mode + ' uses the same prompt, tool, Skill receipt and usage contract, confirmed=' + confirm,
      async (t) => {
        const f = fixture(t);
        const draft = documents(new Map([['draft/ref', 'secret draft']]));
        let executor: CallExecutor;
        if (mode === 'spawn') executor = local(f, confirm);
        else {
          executor = f.adapter;
          f.start(async (session) => {
            assert.ok(session.skill);
            assert.match(session.skill.content[0].text, /Private instructions/);
            assert.throws(() => session.confirmSkill('wrong'));
            if (confirm) session.confirmSkill(session.skill.id);
            assert.deepEqual(
              session.tools.map((tool) => tool.name),
              ['devdoc_read'],
            );
            await assert.rejects(session.invoke('shell', {}));
            await assert.rejects(session.invoke('devdoc_read', { paths: ['other'] }));
            await assert.rejects(
              session.invoke('devdoc_read', { paths: ['draft/ref'], command: 'bad' }),
            );
            assert.equal(
              await session.invoke('devdoc_read', { paths: ['draft/ref'] }),
              'secret draft',
            );
            session.model('generating', 6);
            session.usage(12);
            return answer;
          });
        }
        const counts: (number | undefined)[] = [];
        const phases: string[] = [];
        const result = await runPrompt(
          {
            workspace: f.workspace,
            skills: f.skills,
            supervisor: executor,
            signal: context().signal,
            executionMs: 5000,
            report: (e) => phases.push(e.phase),
          },
          'writing',
          'check',
          { path: 'draft/ref', instruction: 'test', docTypeName: 'test' },
          undefined,
          [draft.reader],
          (n) => counts.push(n),
        );
        assert.deepEqual(result, {
          content: 'answer',
          missingSkill: confirm ? null : 'asd-ste100',
        });
        assert.deepEqual(counts, [12]);
        assert.ok(phases.includes('generating'));
        assert.equal(draft.complete(), true);
        assert.equal(f.listeners.size, 0);
        for (const session of f.sessions) {
          await assert.rejects(session.invoke('devdoc_read', { paths: ['draft/ref'] }));
          session.usage(77);
          assert.deepEqual(counts, [12]);
        }
      },
    );
}

test('stock backend registration and advertised DSH flags never authorize scoped execution', async (t) => {
  const f = fixture(t);
  const requirements = ['text', 'workspaceCwd', 'toolGuard', 'skill', 'readers'] as const;
  f.providers.set('codex', {
    ...provider,
    capabilities: { agentOptions: true, agentPreset: true },
  });
  assert.equal(f.supervisor.delegations.supports('codex', requirements), false);
  assert.deepEqual((await f.adapter.runOnce(f.workspace, base, context())).outcome, {
    kind: 'failed',
    code: runErrors.policyDenied,
  });
  f.start(async () => answer);
  assert.equal(f.supervisor.delegations.supports('codex', requirements), true);
  const { reader } = documents(new Map());
  const skill = await f.skills.prepare(
    f.workspace.path,
    { skill: 'unapproved', prompt: 'task' },
    context().signal,
  );
  for (const extra of [
    { tools: ['shell'] },
    { readers: [{ ...reader, name: 'file' }] },
    { readers: [reader, reader] },
    skill,
    { selection: { provider: 'p', model: 'm' } },
  ]) {
    assert.deepEqual(
      (await f.adapter.runOnce(f.workspace, { ...base, ...extra }, context())).outcome,
      { kind: 'failed', code: runErrors.policyDenied },
    );
  }
  assert.deepEqual(f.events, []);
  const required = await f.skills.prepare(
    f.workspace.path,
    { skill: grant.skill, prompt: 'task' },
    context().signal,
  );
  const result = await f.adapter.runOnce(
    f.workspace,
    { ...base, ...required, requireSkill: true },
    context(),
  );
  assert.deepEqual(result.outcome, { kind: 'failed', code: agentErrors.skillUnavailable });
});

for (const mode of ['spawn', 'scoped'] as const) {
  test(mode + ' uses a validated custom tool independently of document readers', async (t) => {
    const f = fixture(t);
    let calls = 0;
    const tool = defineTool(
      {
        name: 'inspect_ref',
        description: 'Get the allowed value',
        parameters: { type: 'object', required: ['paths'] },
      },
      (raw) => {
        if (
          !raw ||
          typeof raw !== 'object' ||
          !('paths' in raw) ||
          !Array.isArray(raw.paths) ||
          raw.paths.length !== 1 ||
          raw.paths[0] !== 'draft/ref'
        )
          throw Error('unapproved argument');
        return raw.paths[0];
      },
      async (path) => {
        assert.equal(path, 'draft/ref');
        calls++;
        return 'secret draft';
      },
    );
    const input = { ...base, prompt: 'Read draft/ref.', tools: [tool] };
    const allowed = f.supervisor.delegations.scoped('codex', { readers: [], tools: [tool.name] });
    f.start(async (session) => {
      await assert.rejects(session.invoke(tool.name, { paths: ['other'] }), /unapproved argument/);
      assert.equal(await session.invoke(tool.name, { paths: ['draft/ref'] }), 'secret draft');
      return answer;
    });
    assert.deepEqual((await f.adapter.runOnce(f.workspace, input, context())).outcome, {
      kind: 'failed',
      code: runErrors.policyDenied,
    });
    const target = mode === 'spawn' ? local(f, false) : allowed;
    const result = await target.runOnce(f.workspace, input, context());
    assert.equal(result.outcome.kind, 'completed');
    assert.equal(calls, 1);
  });
}

test('a model override requires both Host permission and provider support and uses the catalog', async (t) => {
  const f = fixture(t);
  const allow = f.supervisor.delegations.scoped('codex', {
    readers: [],
    allowModelSelection: true,
  });
  const call = { ...base, selection: { provider: 'p', model: 'm' } };
  f.start(async () => answer);
  assert.deepEqual((await allow.runOnce(f.workspace, call, context())).outcome, {
    kind: 'failed',
    code: runErrors.policyDenied,
  });
  f.start(async () => answer, true);
  assert.deepEqual((await f.adapter.runOnce(f.workspace, call, context())).outcome, {
    kind: 'failed',
    code: runErrors.policyDenied,
  });
  assert.deepEqual(f.events, []);
  assert.equal((await allow.runOnce(f.workspace, call, context())).outcome.kind, 'completed');
  assert.deepEqual(f.specs[0].agentOptions, {
    provider: 'p',
    model: 'm',
    reasoningEffort: undefined,
  });
  f.ctx.sessionPersistence.stat = async () => {
    f.providers.set('codex', provider);
    return undefined;
  };
  assert.deepEqual((await allow.runOnce(f.workspace, call, context())).outcome, {
    kind: 'failed',
    code: runErrors.providerChanged,
  });
  assert.equal(f.specs.length, 1);
});

test('a forged parent or missing handoff cannot exercise a grant or publish a candidate', async (t) => {
  const f = fixture(t);
  f.start(async () => answer);
  const start = f.ctx.subagents.startActivation;
  f.ctx.subagents.startActivation = (spec) => start({ ...spec, parent: { ...spec.parent } });
  assert.deepEqual((await f.adapter.runOnce(f.workspace, base, context())).outcome, {
    kind: 'failed',
    code: agentErrors.scope,
  });
  f.ctx.subagents.startActivation = async () => ({
    childId: brandString<SessionId>('wrong'),
    result: Promise.resolve(answer),
    async dispose() {},
  });
  assert.deepEqual((await f.adapter.runOnce(f.workspace, base, context())).outcome, {
    kind: 'failed',
    code: agentErrors.scope,
  });
  assert.equal(f.sessions.length, 0);
  assert.equal(f.runner.available, 2);
});

test('non-serializable tool definitions never claim capacity', async (t) => {
  const f = fixture(t);
  const invalid = defineTool(
    { name: 'invalid', description: 'test', parameters: { invalid() {} } },
    () => true,
    async () => 'never',
  );
  const result = await f.supervisor.runOnce(f.workspace, { ...base, tools: [invalid] }, context());
  assert.deepEqual(result.outcome, { kind: 'failed', code: runErrors.invalidCall });
  assert.equal(f.runner.available, 2);
  assert.deepEqual(f.events, []);
});

test('concurrent sibling invocations cannot exchange tools, and expired calls are rejected', async (t) => {
  const f = fixture(t);
  const both = gate();
  const reads: string[] = [];
  f.start(async (session, prompt) => {
    if (f.sessions.length === 2) both.resolve();
    await both.promise;
    const text = await session.invoke('devdoc_read', { paths: ['draft'] });
    reads.push(text);
    assert.equal(text, prompt);
    return answer;
  });
  const results = await Promise.all(
    ['first', 'second'].map((prompt) =>
      f.adapter.runOnce(
        f.workspace,
        {
          ...base,
          prompt,
          readers: [documents(new Map([['draft', prompt]])).reader],
        },
        context(),
      ),
    ),
  );
  for (const receipt of results) assert.equal(receipt.outcome.kind, 'completed');
  assert.deepEqual(reads.sort(), ['first', 'second']);
  assert.notEqual(f.sessions[0], f.sessions[1]);
  assert.equal(f.events.filter((e) => e === 'release').length, 1);
});

test('cancellation revokes tools and retains capacity until pending readers settle', async (t) => {
  const f = fixture(t);
  const started = gate();
  const release = gate<string>();
  const reader: Reader = {
    ...documents(new Map()).reader,
    async read() {
      started.resolve();
      return release.promise;
    },
  };
  const cancel = new AbortController();
  let work: Promise<string> | undefined;
  f.start(async (session) => {
    work = session.invoke(reader.name, { paths: ['draft'] });
    await work;
    return answer;
  });
  const pending = f.adapter.runOnce(
    f.workspace,
    { ...base, readers: [reader] },
    { ...context(), signal: cancel.signal },
  );
  await started.promise;
  cancel.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.runner.available, 1);
  assert.equal(f.events.includes('release'), false);
  release.resolve('late');
  assert.ok(work);
  await assert.rejects(work);
  assert.deepEqual(await pending, { outcome: { kind: 'cancelled' }, cleanup: 'confirmed' });
  assert.equal(f.runner.available, 2);
});

test('lost authorization during a read withholds tool output and the candidate', async (t) => {
  const f = fixture(t);
  const reader: Reader = {
    ...documents(new Map()).reader,
    async read() {
      f.workspace.sessionIds.length = 0;
      return 'private';
    },
  };
  let withheld = false;
  f.start(async (session) => {
    await assert.rejects(session.invoke(reader.name, { paths: ['draft'] }), /AGENT_SCOPE/);
    withheld = true;
    return answer;
  });
  const receipt = await f.adapter.runOnce(f.workspace, { ...base, readers: [reader] }, context());
  assert.equal(withheld, true);
  assert.deepEqual(receipt.outcome, { kind: 'failed', code: agentErrors.scope });
});
