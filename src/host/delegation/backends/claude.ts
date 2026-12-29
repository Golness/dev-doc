import { randomUUID } from 'node:crypto';
import { check, identifier, object, result, text, tokens, type Turn, type Wire } from './wire';

export function claudeArgs(turn: Turn) {
  const { model, effort, mcp, session } = turn;
  const args = [
    '-p',
    '--no-session-persistence',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--replay-user-messages',
  ];
  const access = session.access ?? {};
  if (access.nativeTools === false) args.push('--bare', '--tools', '');
  if (access.skills === false) args.push('--disable-slash-commands');
  if (access.mcp === false) args.push('--strict-mcp-config');
  if (access.approvals === false) args.push('--permission-mode', 'dontAsk');
  else if (turn.approve) args.push('--permission-prompt-tool', 'stdio');
  const deny = new Set(access.denyTools);
  if (access.reads === false) deny.add('Read').add('Glob').add('Grep');
  if (access.skills === false) deny.add('Skill');
  for (const name of deny) check(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(name));
  if (access.shell === false) deny.add('Bash').add('PowerShell');
  if (access.edits === false) deny.add('Edit').add('Write').add('NotebookEdit');
  if (access.multiAgent === false) deny.add('Agent').add('Task');
  if (access.webSearch === false) deny.add('WebSearch').add('WebFetch');
  if (deny.size && access.nativeTools !== false) args.push('--disallowedTools', ...deny);
  const settings = {
    ...(access.hooks === false ? { disableAllHooks: true } : {}),
    ...(access.memory === false ? { autoMemoryEnabled: false } : {}),
  };
  if (Object.keys(settings).length && access.nativeTools !== false)
    args.push('--settings', JSON.stringify(settings));
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (mcp) {
    // Claude expands the environment placeholder. Never include a ticket in process arguments.
    const server = { ...mcp, env: { DEVDOC_MCP: '${DEVDOC_MCP}' } };
    args.push(
      '--mcp-config',
      JSON.stringify({ mcpServers: { devdoc: server } }),
      '--allowedTools',
      ...session.tools.map((t) => 'mcp__devdoc__' + t.name),
    );
  }
  return args;
}

export async function claude(wire: Wire, turn: Turn) {
  const { session, prompt } = turn;
  const uuid = session.skill?.id ?? randomUUID();
  const content = [...(session.skill?.content ?? []), { type: 'text', text: prompt }];
  await wire.send({
    type: 'user',
    uuid,
    session_id: '',
    parent_tool_use_id: null,
    message: { role: 'user', content },
  });
  if (!turn.approve) wire.end();
  let sessionId: string | undefined;
  while (true) {
    const frame = await wire.next();
    if (frame.type === 'control_request' && turn.approve) {
      check(sessionId && (!frame.session_id || frame.session_id === sessionId));
      const request = object(frame.request);
      check(request.subtype === 'can_use_tool');
      const name = identifier(request.tool_name);
      const ok = await turn.approve(name, request);
      await wire.send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: identifier(frame.request_id),
          response: ok
            ? { behavior: 'allow', updatedInput: object(request.input) }
            : { behavior: 'deny', message: 'Permission denied' },
        },
      });
    } else if (frame.type === 'system' && frame.subtype === 'init') {
      check(!sessionId);
      sessionId = identifier(frame.session_id);
      if (turn.model) check(frame.model === turn.model);
    } else if (
      frame.type === 'user' &&
      frame.isReplay === true &&
      session.skill &&
      frame.uuid === uuid
    ) {
      check(sessionId && frame.session_id === sessionId && frame.parent_tool_use_id == null);
      const blocks = object(frame.message).content;
      check(
        Array.isArray(blocks) &&
          blocks.length === content.length &&
          content.every((block, i) => {
            const received = object(blocks[i]);
            return received.type === block.type && received.text === block.text;
          }),
      );
      session.confirmSkill(uuid);
    } else if (frame.type === 'assistant') {
      check(sessionId && frame.session_id === sessionId);
      const blocks = object(frame.message).content;
      check(Array.isArray(blocks));
      for (const raw of blocks) {
        const block = object(raw);
        if (block.type === 'thinking') session.model('thinking', text(block.thinking).length);
        if (block.type === 'text') {
          session.model('generating', text(block.text).length);
        }
      }
    } else if (frame.type === 'result') {
      check(sessionId && frame.session_id === sessionId);
      if (frame.usage) {
        const usage = object(frame.usage);
        const values = [
          usage.input_tokens,
          usage.output_tokens,
          usage.cache_creation_input_tokens ?? 0,
          usage.cache_read_input_tokens ?? 0,
        ];
        if (
          values.every(
            (n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
          )
        )
          tokens(
            session,
            values.reduce((a, b) => a + b, 0),
          );
      }
      if (frame.stop_reason === 'max_tokens') return result('max-tokens');
      if (frame.stop_reason === 'refusal') return result('refusal');
      if (frame.subtype !== 'success' || frame.is_error !== false) return result('error');
      return result('completed', text(frame.result));
    }
  }
}
