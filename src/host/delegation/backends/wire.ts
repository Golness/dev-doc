import type { Readable, Writable } from 'node:stream';
import { record as object } from '../../../shared/commandFields';
import { JSON_RESPONSE_BYTES } from '../../../shared/protocol';
import type { DelegationSession } from '../bridge';

export type Frame = Record<string, unknown>;
export { object };
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid delegation protocol');
}

export function identifier(value: unknown) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 512);
  return value;
}

export function text(value: unknown) {
  check(typeof value === 'string');
  return value;
}

export function result(
  stopReason: 'completed' | 'aborted' | 'max-tokens' | 'refusal' | 'error',
  value = '',
) {
  return {
    stopReason,
    output: stopReason === 'completed' ? [{ type: 'text' as const, text: value }] : [],
  };
}

// Bound a line before decoding it. A missing newline must not grow a readline buffer forever.
const MAX_FRAME = JSON_RESPONSE_BYTES + 4096;
export async function* frames(stream: Readable) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    check(Buffer.isBuffer(chunk));
    for (let start = 0; start < chunk.length; ) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      check(size <= MAX_FRAME);
      parts.push(part);
      if (end < 0) break;
      const line = decoder.decode(Buffer.concat(parts, size));
      size = 0;
      parts = [];
      start = end + 1;
      if (line.trim()) yield object(JSON.parse(line));
    }
  }
  check(size === 0);
}

export function send(stream: Writable, value: Frame) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  check(bytes.length <= MAX_FRAME);
  return new Promise<void>((resolve, reject) => {
    stream.write(bytes, (err) => (err ? reject(err) : resolve()));
  });
}

export interface Turn {
  approve?: (operation: string, details: Frame) => Promise<boolean>;
  client?: import('./provider').AcpClient;
  session: DelegationSession;
  signal: AbortSignal;
  cwd: string;
  prompt: string;
  model?: string;
  effort?: string;
  mcp?: { command: string; args: string[]; env: Record<string, string> };
}

export class Wire {
  private readonly input;
  private serial = 0;
  constructor(
    stdout: Readable,
    private readonly stdin: Writable,
    private readonly signal: AbortSignal,
    private readonly rpc: boolean,
  ) {
    this.input = frames(stdout);
  }

  async next() {
    this.signal.throwIfAborted();
    const frame = await this.input.next();
    this.signal.throwIfAborted();
    check(!frame.done);
    return frame.value;
  }

  send(frame: Frame) {
    this.signal.throwIfAborted();
    return send(this.stdin, this.rpc ? { jsonrpc: '2.0', ...frame } : frame);
  }

  end() {
    this.stdin.end();
  }

  async close() {
    await this.input.return(undefined);
  }

  // Both protocols have one outstanding client request. Service child requests while waiting.
  async request(method: string, params: Frame, event: (frame: Frame) => Promise<void>) {
    const id = ++this.serial;
    await this.send({ id, method, params });
    while (true) {
      const frame = await this.next();
      if (this.rpc) check(frame.jsonrpc === '2.0');
      if (typeof frame.method === 'string') await event(frame);
      else {
        check(frame.id === id && !('error' in frame));
        return object(frame.result);
      }
    }
  }
}

export function definitions(session: DelegationSession) {
  return session.tools.map(({ name, description, parameters }) => ({
    name,
    description,
    inputSchema: parameters,
  }));
}

export function tokens(session: DelegationSession, count: unknown) {
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) session.usage(count);
}

export function append(value: string, part: string) {
  check(value.length + part.length <= 256 * 1024);
  return value + part;
}
