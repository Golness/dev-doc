// Offline process speaking the three native protocols. The MCP relay is the packaged executable.
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const [kind, ...args] = process.argv.slice(2);
const scenario = process.env.FIXTURE_CASE;
const send = (frame, stream = process.stdout) => stream.write(JSON.stringify(frame) + '\n');
const lines = (stream) => {
  const iterator = createInterface({ input: stream })[Symbol.asyncIterator]();
  return async () => JSON.parse((await iterator.next()).value);
};
const next = lines(process.stdin);
const read = async (method) => {
  const frame = await next();
  assert.equal(frame.method, method);
  return frame;
};
const rpc = kind === 'acp' ? { jsonrpc: '2.0' } : {};
const reply = (frame, result) => send({ ...rpc, id: frame.id, result });
const notify = (method, params) => send({ ...rpc, method, params });
const draft = { paths: ['draft/test.md'] };
function verify(input) {
  assert.doesNotMatch(JSON.stringify(args), /offline snapshot|Offline instructions|[0-9a-f]{64}:/);
  if (scenario === 'managed' || scenario === 'managed-read') {
    assert.equal(input.length, 1);
    assert.match(input[0].text, /Use trace-diagnose at/);
    assert.doesNotMatch(JSON.stringify(input), /fixture-password|skill:\/\//);
    assert.ok(existsSync('skills/trace-diagnose/references/es-investigation.md'));
    assert.ok(!existsSync('.env'));
    assert.equal(process.env.AI_TEST_ES_PASSWORD, 'fixture-password');
    assert.equal(process.env.AI_PROD_ES_PASSWORD, undefined);
    return;
  }
  if (scenario === 'reference') {
    assert.equal(input.length, 1);
    assert.match(input[0].text, /skill:\/\/fixture\/SKILL.md/);
    assert.doesNotMatch(input[0].text, /Offline instructions|offline snapshot/);
    return;
  }
  assert.equal(input.length, 2);
  assert.equal(input[0].text, 'Skill: fixture\n\nOffline instructions');
  assert.doesNotMatch(input[1].text, /Offline instructions|offline snapshot/);
}
async function exercise(definitions, invoke) {
  assert.deepEqual(definitions.map((t) => t.name).sort(), ['devdoc_echo', 'devdoc_read']);
  assert.ok(definitions.every((t) => t.inputSchema.type === 'object'));
  assert.equal(await invoke('unauthorized', {}), undefined);
  assert.equal(await invoke('devdoc_read', { paths: ['../other'] }), undefined);
  assert.equal(await invoke('devdoc_echo', { text: 'ok' }), 'ok');
  if (scenario === 'reference') {
    assert.match(
      await invoke('devdoc_read', { paths: ['skill://fixture/SKILL.md'] }),
      /Offline instructions/,
    );
  }
  const snapshot = await invoke('devdoc_read', draft);
  assert.equal(snapshot, 'offline snapshot');
  return 'Read ' + snapshot;
}
async function mcp(server) {
  const env =
    kind === 'acp'
      ? Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
      : { DEVDOC_MCP: process.env.DEVDOC_MCP };
  const child = spawn(server.command, server.args, {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'exit');
  const receive = lines(child.stdout);
  let serial = 0;
  async function query(method, params) {
    const id = ++serial;
    send({ jsonrpc: '2.0', id, method, params }, child.stdin);
    const frame = await receive();
    assert.equal(frame.id, id);
    return frame.result;
  }
  try {
    const info = await query('initialize', { protocolVersion: '2025-06-18' });
    assert.ok(info.capabilities.tools);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' }, child.stdin);
    return await exercise((await query('tools/list', {})).tools, async (name, input) => {
      const result = await query('tools/call', { name, arguments: input });
      if (!result.isError) return result.content[0].text;
    });
  } finally {
    child.stdin.end();
    await closed;
  }
}
if (scenario === 'oversize') {
  process.stdout.write('x'.repeat(3 * 1024 * 1024));
} else if (kind === 'claude-code') {
  if (scenario === 'probe') {
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
  } else {
    for (const arg of [
      '--bare',
      '--tools',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--permission-mode',
    ])
      assert.ok(!args.includes(arg));
    assert.equal(
      args.includes('--disallowedTools'),
      scenario === 'limited' || scenario === 'managed-read',
    );
    if (scenario === 'managed-read')
      assert.ok(args.includes('Edit') && args.includes('Agent') && !args.includes('Bash'));
    if (scenario === 'limited') assert.ok(args.includes('Bash') && args.includes('Edit'));
  }
  const frame = await next();
  const session_id = 'claude';
  send({ type: 'system', subtype: 'init', session_id, model: args[args.indexOf('--model') + 1] });
  let answer = 'probe';
  if (scenario !== 'probe') {
    verify(frame.message.content);
    if (scenario === 'approve') {
      assert.ok(args.includes('--permission-prompt-tool'));
      send({
        type: 'control_request',
        request_id: 'a',
        session_id,
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'example' } },
      });
      assert.equal((await next()).response.response.behavior, 'allow');
    }
    send({ ...frame, isReplay: scenario !== 'wrong', session_id });
    const { mcpServers } = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
    assert.equal(mcpServers.devdoc.env.DEVDOC_MCP, '${DEVDOC_MCP}');
    answer = await mcp(mcpServers.devdoc);
  } else assert.ok(!args.includes('--mcp-config'));
  send({ type: 'assistant', session_id, message: { content: [{ type: 'text', text: answer }] } });
  send({
    type: 'result',
    session_id,
    subtype: 'success',
    result: answer,
    is_error: false,
    usage: { input_tokens: 2, output_tokens: 7 },
  });
} else {
  assert.equal(kind, 'acp');
  if (scenario === 'limited') assert.deepEqual(args, ['--read-only', '--no-shell']);
  const init = await read('initialize');
  assert.equal(init.params.clientCapabilities.terminal, scenario === 'approve');
  reply(init, { protocolVersion: 1 });
  const open = await read('session/new');
  const sessionId = 'acp';
  const configOptions = [
    { category: 'model', type: 'select', id: 'model', currentValue: 'default' },
  ];
  reply(open, { sessionId, configOptions });
  let query = await next();
  if (query.method === 'session/set_config_option') {
    configOptions[0].currentValue = query.params.value;
    reply(query, { configOptions });
    query = await read('session/prompt');
  }
  let answer = 'probe';
  if (scenario !== 'probe') {
    verify(query.params.prompt);
    send({
      ...rpc,
      id: 40,
      method: 'session/request_permission',
      params: {
        sessionId,
        options: [
          { kind: 'allow_always', optionId: 'always' },
          { kind: 'allow_once', optionId: 'once' },
        ],
      },
    });
    const decision = (await next()).result.outcome;
    if (scenario === 'approve') {
      assert.deepEqual(decision, { outcome: 'selected', optionId: 'once' });
      send({ ...rpc, id: 41, method: 'fs/read_text_file', params: { sessionId, path: 'test.md' } });
      assert.deepEqual((await next()).result, { content: 'sample' });
      send({
        ...rpc,
        id: 42,
        method: 'terminal/create',
        params: { sessionId, command: 'example' },
      });
      assert.deepEqual((await next()).result, { terminalId: 'example' });
    } else assert.equal(decision.outcome, 'cancelled');
    if (scenario !== 'missing') answer = await mcp(open.params.mcpServers[0]);
  } else assert.deepEqual(open.params.mcpServers, []);
  notify('session/update', {
    sessionId: scenario === 'wrong' ? 'bad' : sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } },
  });
  reply(query, { stopReason: 'end_turn', usage: { totalTokens: 9 } });
}
