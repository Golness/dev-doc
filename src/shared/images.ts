import { transportErrors } from './errors/transport';
import { workspaceErrors } from './errors/workspace';
import { AppError } from './errors';
import { fields, record, string } from './commandFields';

export const MAX_IMAGE_BYTES = 8_000_000;
export const IMAGE_WIRE_LIMIT = 12 * 1024 * 1024;
export const imageSource = /^assets\/images\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/;
export interface ImageSelection {
  workspaceId: string;
  directory: string;
  path: string;
  expectedProjectPath: string;
}
export type ImageCommand =
  | ({ operation: 'putImage'; base64: string } & ImageSelection)
  | ({ operation: 'readImage'; source: string } & ImageSelection);

/** Canonical Base64 only; native rules also check raster signatures and content identity. */
export function imageBase64(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new AppError(workspaceErrors.imageInvalid);
  }
  return value;
}
export function parseImageCommand(input: Record<string, unknown>): ImageCommand | null {
  if (input.operation !== 'putImage' && input.operation !== 'readImage') return null;
  fields(input, [
    'operation',
    'workspaceId',
    'directory',
    'path',
    'expectedProjectPath',
    input.operation === 'putImage' ? 'base64' : 'source',
  ]);
  const selection = {
    workspaceId: string(input.workspaceId),
    directory: string(input.directory),
    path: string(input.path),
    expectedProjectPath: string(input.expectedProjectPath),
  };
  if (input.operation === 'putImage')
    return { ...selection, operation: 'putImage', base64: imageBase64(input.base64) };
  const source = string(input.source);
  if (!imageSource.test(source)) throw new AppError(workspaceErrors.imageInvalid);
  return { ...selection, operation: 'readImage', source };
}
export function parseImageStored(value: unknown): { source: string } {
  const input = record(value);
  fields(input, ['kind', 'source']);
  if (
    input.kind !== 'imageStored' ||
    typeof input.source !== 'string' ||
    !imageSource.test(input.source)
  ) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  return { source: input.source };
}
export function parseImage(value: unknown): { base64: string; contentType: string } {
  const input = record(value);
  fields(input, ['kind', 'base64', 'contentType']);
  if (
    input.kind !== 'image' ||
    typeof input.contentType !== 'string' ||
    !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(input.contentType)
  ) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  return { base64: imageBase64(input.base64), contentType: input.contentType };
}
