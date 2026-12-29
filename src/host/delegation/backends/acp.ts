import {
  append,
  check,
  identifier,
  object,
  result,
  text,
  tokens,
  type Frame,
  type Turn,
  type Wire,
} from './wire';

function option(options: unknown, category: string) {
  check(Array.isArray(options));
  const matches = options
    .map(object)
    .filter((item) => item.category === category && item.type === 'select');
  check(matches.length === 1);
  return matches[0];
}

export async function acp(wire: Wire, turn: Turn) {
  const { session, cwd, prompt, mcp } = turn;
  const { client } = turn;
  const fs = {
    readTextFile: !!client?.readTextFile && session.access?.reads !== false,
    writeTextFile: !!client?.writeTextFile && session.access?.edits !== false,
  };
  const terminal = !!client?.terminal && session.access?.shell !== false;
  let sessionId: string | undefined;
  let submitted = false;
  let answer = '';
  const event = async (frame: Frame) => {
    const { method, id } = frame;
    if (id !== undefined) {
      check(Number.isSafeInteger(id) || typeof id === 'string');
      const params = object(frame.params);
      check(submitted && sessionId && params.sessionId === sessionId);
      if (method === 'session/request_permission') {
        const options = Array.isArray(params.options) ? params.options.map(object) : [];
        const once = options.find((item) => item.kind === 'allow_once');
        const ok = once && (await turn.approve?.(method, params));
        await wire.send({
          id,
          result: {
            outcome: ok
              ? { outcome: 'selected', optionId: identifier(once.optionId) }
              : { outcome: 'cancelled' },
          },
        });
      } else if (method === 'fs/read_text_file' && fs.readTextFile && client?.readTextFile) {
        await wire.send({ id, result: await client.readTextFile(params) });
      } else if (method === 'fs/write_text_file' && fs.writeTextFile && client?.writeTextFile) {
        await wire.send({ id, result: await client.writeTextFile(params) });
      } else if (
        terminal &&
        client?.terminal &&
        typeof method === 'string' &&
        /^terminal\/(create|output|release|wait_for_exit|kill)$/.test(method)
      ) {
        await wire.send({ id, result: await client.terminal(method, params) });
      } else {
        await wire.send({ id, error: { code: -32601, message: 'Request not allowed' } });
      }
      return;
    }
    if (!submitted || method !== 'session/update') return;
    const params = object(frame.params);
    check(params.sessionId === sessionId);
    const update = object(params.update);
    if (update.sessionUpdate === 'agent_thought_chunk') {
      const block = object(update.content);
      if (block.type === 'text') session.model('thinking', text(block.text).length);
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      const block = object(update.content);
      if (block.type === 'text') {
        const delta = text(block.text);
        answer = append(answer, delta);
        session.model('generating', delta.length);
      }
    }
  };
  const info = await wire.request(
    'initialize',
    {
      protocolVersion: 1,
      clientCapabilities: { fs, terminal },
    },
    event,
  );
  check(info.protocolVersion === 1);
  const mcpServers = mcp
    ? [
        {
          name: 'devdoc',
          command: mcp.command,
          args: mcp.args,
          env: Object.entries(mcp.env).map(([name, value]) => ({ name, value })),
        },
      ]
    : [];
  const opened = await wire.request('session/new', { cwd, mcpServers }, event);
  sessionId = identifier(opened.sessionId);
  let options = opened.configOptions;
  for (const [category, value] of [
    ['model', turn.model],
    ['thought_level', turn.effort],
  ] as const) {
    if (!value) continue;
    const configId = identifier(option(options, category).id);
    const updated = await wire.request(
      'session/set_config_option',
      { sessionId, configId, value },
      event,
    );
    options = updated.configOptions;
    check(option(options, category).currentValue === value);
  }
  if (turn.model) check(option(options, 'model').currentValue === turn.model);
  submitted = true;
  const response = await wire.request(
    'session/prompt',
    { sessionId, prompt: [...(session.skill?.content ?? []), { type: 'text', text: prompt }] },
    event,
  );
  if (response.usage) tokens(session, object(response.usage).totalTokens);
  switch (response.stopReason) {
    case 'end_turn':
      if (session.skill) session.confirmSkill(session.skill.id);
      return result('completed', answer);
    case 'max_tokens':
      return result('max-tokens');
    case 'refusal':
      return result('refusal');
    case 'cancelled':
      return result('aborted');
    default:
      return result('error');
  }
}
