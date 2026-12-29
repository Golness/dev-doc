// Optional CLI check. Claude Code sees only a fresh profile and a loopback model.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

function respond(req, res, data, seen) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (type, fields) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  if (req.url.startsWith('/v1/messages')) {
    send('message_start', {
      message: {
        id: 'msg_' + randomUUID(),
        model: data.model,
        type: 'message',
        role: 'assistant',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 0 },
      },
    });
    send('content_block_start', {
      index: 0,
      content_block: seen
        ? { type: 'text', text: '' }
        : { type: 'tool_use', id: 'toolu_mock', name: 'mcp__devdoc__devdoc_read', input: {} },
    });
    send('content_block_delta', {
      index: 0,
      delta: seen
        ? { type: 'text_delta', text: 'Read offline snapshot' }
        : {
            type: 'input_json_delta',
            partial_json: '{"paths":["draft/test.md"]}',
          },
    });
    send('content_block_stop', { index: 0 });
    send('message_delta', {
      delta: { stop_reason: seen ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { input_tokens: 2, output_tokens: 4 },
    });
    send('message_stop', {});
  }
  res.end();
}

export async function offlineModel(kind, executable, dir) {
  let requests = 0;
  let failure;
  const server = createServer(async (req, res) => {
    try {
      assert.ok(++requests <= 2);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      const input = JSON.stringify(data.messages ?? data.input);
      const seen = requests === 2;
      assert.ok(input.includes('Use trace-diagnose at') && input.includes('Read draft/test.md'));
      assert.doesNotMatch(input, /fixture-password|fixture-user|skill:\/\//);
      assert.equal(input.includes('offline snapshot'), seen);
      const tool = 'mcp__devdoc__devdoc_read';
      assert.ok(data.tools.some((item) => item.name === tool));
      respond(req, res, data, seen);
    } catch (error) {
      failure = error;
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    launch: {
      argv: [executable],
      env: {
        HOME: dir,
        USERPROFILE: dir,
        APPDATA: dir,
        LOCALAPPDATA: dir,
        CLAUDE_CONFIG_DIR: dir,
        ANTHROPIC_API_KEY: 'offline',
        ANTHROPIC_BASE_URL: url,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '127.0.0.1',
      },
    },
    verify() {
      if (failure) throw failure;
      assert.equal(requests, 2);
      console.log('Verified ' + kind + ' CLI against the local model fixture.');
    },
    async close() {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}
