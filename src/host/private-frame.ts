import { transportErrors } from '../shared/errors/transport';
import type { Readable } from 'node:stream';
import { AppError } from '../shared/workspace';

export const FRAME_LIMIT = 64 * 1024;

/**
 * Decode the first length-prefixed UTF-8 JSON frame without owning the stream's lifetime.
 * Validate the header and remaining budget before payload allocation; reject trailing bytes
 * in the completing chunk. Later chunks belong to the caller after this promise settles.
 * EOF, framing errors, invalid JSON/UTF-8 and abort reject. Every exit removes owned listeners;
 * the caller must still close the stream/process. The decoded value needs schema validation.
 */
export function readPrivateFrame(stream: Readable, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const header = Buffer.alloc(4);
    let headerBytes = 0;
    let payload: Buffer | undefined;
    let payloadBytes = 0;
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', fail);
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const onEnd = () => fail(new AppError(transportErrors.workerClosed, 503));
    const onAbort = () => fail(signal.reason);
    const onData = (chunk: Buffer) => {
      if (!Buffer.isBuffer(chunk) || chunk.length > FRAME_LIMIT + 4) {
        fail(new AppError(transportErrors.invalidFrame));
        return;
      }
      let offset = 0;
      if (headerBytes < 4) {
        const count = Math.min(4 - headerBytes, chunk.length);
        chunk.copy(header, headerBytes, 0, count);
        headerBytes += count;
        offset = count;
        if (headerBytes < 4) {
          return;
        }
      }
      const length = header.readUInt32BE();
      if (!length || length > FRAME_LIMIT || chunk.length - offset > length - payloadBytes) {
        fail(new AppError(transportErrors.invalidFrame));
        return;
      }
      payload ??= Buffer.alloc(length);
      payloadBytes += chunk.copy(payload, payloadBytes, offset);
      if (payloadBytes !== length) {
        return;
      }
      try {
        const value: unknown = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(payload),
        );
        cleanup();
        resolve(value);
      } catch (error) {
        fail(error);
      }
    };
    stream.on('data', onData).once('end', onEnd).once('error', fail);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
}
