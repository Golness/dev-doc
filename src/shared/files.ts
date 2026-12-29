/** Bounded document file contracts shared by Client and Host. */
import { transportErrors } from './errors/transport';
import { DOCUMENT_TEXT_BYTES } from './protocol';
import { AppError } from './errors';
import { fields, record, string } from './commandFields';

const MAX_LISTED_FILES = 1024;

export interface DocumentFile {
  /** Slash-separated path relative to the selected document directory. */
  path: string;
  folder?: boolean;
  size: number;
  modified: number | null;
}
export interface FileList {
  kind: 'files';
  files: DocumentFile[];
}
export interface FileContent {
  kind: 'file';
  text: string;
}

export function parseFiles(value: unknown): FileList {
  const input = record(value);
  fields(input, ['kind', 'files']);
  if (
    input.kind !== 'files' ||
    !Array.isArray(input.files) ||
    input.files.length > MAX_LISTED_FILES
  ) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  const seen = new Set<string>();
  const files = input.files.map((value) => {
    const item = record(value);
    fields(item, ['path', 'size', 'modified', 'folder']);
    const path = string(item.path);
    if (
      (item.folder !== undefined && item.folder !== true) ||
      seen.has(path) ||
      typeof item.size !== 'number' ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      (item.modified !== null &&
        (typeof item.modified !== 'number' ||
          !Number.isSafeInteger(item.modified) ||
          item.modified < 0))
    ) {
      throw new AppError(transportErrors.invalidResponse, 502);
    }
    seen.add(path);
    return {
      path,
      size: item.size,
      modified: item.modified,
      ...(item.folder === true ? { folder: true } : {}),
    };
  });
  return { kind: 'files', files };
}

export function parseFile(value: unknown): FileContent {
  const input = record(value);
  fields(input, ['kind', 'text']);
  if (
    input.kind !== 'file' ||
    typeof input.text !== 'string' ||
    new TextEncoder().encode(input.text).length > DOCUMENT_TEXT_BYTES
  ) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  return { kind: 'file', text: input.text };
}

export function verifyEntryChange(value: unknown, path: string) {
  const reply = record(value);
  fields(reply, ['kind', 'path']);
  if (reply.kind !== 'entryChanged' || reply.path !== path)
    throw new AppError(transportErrors.invalidResponse, 502);
  return { kind: 'entryChanged', path };
}
