import { AppError } from './errors';
import { responseError } from './errors/response';
import { transportErrors } from './errors/transport';

/**
 * Decode bounded strict UTF-8 JSON (2 MiB by default; 12 MiB for raster reads).
 * Release the reader on every exit; private control frames keep their separate 64 KiB budget.
 * Non-success responses become AppError; callers still validate successful payload schemas.
 */
export async function readResponse(
  response: Response,
  limit: number,
  source: 'worker' | 'host',
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        break;
      }
      size += item.value.byteLength;
      if (size > limit) {
        throw new AppError(transportErrors.responseTooLarge, 502);
      }
      chunks.push(item.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  if (!response.ok) throw responseError(value, response.status, source);
  return value;
}
