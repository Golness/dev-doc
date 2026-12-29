import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DelegationSession } from '../bridge';
import { check, definitions, frames, identifier, object, send } from './wire';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// The native client starts the stdio relay. Only this activation knows the pipe and ticket.
export async function openTools(session: DelegationSession, owner: AbortController) {
  const name = 'devdoc-' + randomBytes(16).toString('hex');
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name);
  const ticket = randomBytes(32).toString('hex');
  let socket: Socket | undefined;
  let pending: Promise<void> | undefined;
  let listed = false;
  const signal = owner.signal;
  async function serve(peer: Socket) {
    let authenticated = false;
    let initialized = false;
    let ready = false;
    for await (const frame of frames(peer)) {
      signal.throwIfAborted();
      if (!authenticated) {
        check(frame.ticket === ticket);
        authenticated = true;
        continue;
      }
      check(frame.jsonrpc === '2.0');
      const { id, method } = frame;
      if (id === undefined) {
        if (method === 'notifications/initialized') {
          check(initialized);
          ready = true;
        }
        continue;
      }
      check((typeof id === 'string' && id.length <= 512) || Number.isSafeInteger(id));
      const respond = (result: object) => send(peer, { jsonrpc: '2.0', id, result });
      if (method === 'initialize') {
        check(!initialized);
        const version = identifier(object(frame.params).protocolVersion);
        await respond({
          protocolVersion: versions.includes(version) ? version : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'devdoc', version: '1.0.0' },
        });
        initialized = true;
      } else if (method === 'ping') {
        await respond({});
      } else if (ready && method === 'tools/list') {
        await respond({
          tools: definitions(session).map((tool) =>
            session.readerNames?.includes(tool.name)
              ? {
                  ...tool,
                  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
                }
              : tool,
          ),
        });
        listed = true;
      } else if (listed && method === 'tools/call') {
        const params = object(frame.params);
        let reply: object;
        try {
          const value = await session.invoke(
            identifier(params.name),
            params.arguments === undefined ? {} : object(params.arguments),
            signal,
          );
          reply = { content: [{ type: 'text', text: value }] };
        } catch {
          reply = { isError: true, content: [{ type: 'text', text: 'Tool call failed' }] };
        }
        signal.throwIfAborted();
        await respond(reply);
      } else {
        await send(peer, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method unavailable' },
        });
      }
    }
  }
  const server = createServer((peer) => {
    if (socket || signal.aborted) {
      peer.destroy();
      return;
    }
    socket = peer;
    peer.on('error', () => peer.destroy());
    pending = serve(peer).catch(() => {
      if (!signal.aborted) owner.abort();
    });
  });
  server.maxConnections = 1;
  server.listen(path);
  await once(server, 'listening');
  server.on('error', () => owner.abort());
  return {
    spec: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./delegation-mcp.js', import.meta.url))],
      env: { DEVDOC_MCP: ticket + ':' + path },
    },
    listed: () => listed,
    async close() {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      socket?.destroy();
      await Promise.all([pending, closed]);
    },
  };
}
