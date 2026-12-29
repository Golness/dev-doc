import { workspaceErrors } from '../shared/errors/workspace';
import { AppError } from '../shared/errors';
import { imageSource, MAX_IMAGE_BYTES } from '../shared/images';

export type ReadStoredImage = (
  source: string,
  signal: AbortSignal,
) => Promise<{ base64: string; contentType: string }>;

export function readStoredImage(read: ReadStoredImage, source: string, signal: AbortSignal) {
  if (!imageSource.test(source)) return;
  return read(source, signal).then(({ base64, contentType }) => {
    signal.throwIfAborted();
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    return new Blob([bytes], { type: contentType });
  });
}

export const MAX_PASTE_FILES = 32;
export const MAX_PASTE_BYTES = 16_000_000;

export interface DocumentImages {
  scope: symbol;
  read: (source: string, signal: AbortSignal) => Promise<Blob> | undefined;
  store: (base64: string, signal: AbortSignal) => Promise<string>;
  onBusy: (busy: boolean) => void;
  onError: (error: unknown) => void;
}

/** Files take precedence over clipboard items to avoid duplicating the same screenshot. */
export function clipboardImages(data: DataTransfer): File[] {
  const files = Array.from(data.files).filter((file) => file.type.startsWith('image/'));
  return files.length
    ? files
    : Array.from(data.items)
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .flatMap((item) => {
          const file = item.getAsFile();
          return file ? [file] : [];
        });
}

export function validateImages(files: File[]): void {
  if (
    files.length > MAX_PASTE_FILES ||
    files.reduce((sum, file) => sum + file.size, 0) > MAX_PASTE_BYTES ||
    files.some((file) => file.size > MAX_IMAGE_BYTES)
  )
    throw new AppError(workspaceErrors.imageTooLarge);
  if (files.some((file) => !file.size || !/^image\/(png|jpeg|gif|webp)$/.test(file.type))) {
    throw new AppError(workspaceErrors.imageInvalid);
  }
}

function read(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onloadend = () => {
      signal.removeEventListener('abort', abort);
      if (!signal.aborted && typeof reader.result === 'string') {
        resolve(reader.result.slice(reader.result.indexOf(',') + 1));
      } else reject(signal.reason ?? new AppError(workspaceErrors.imageInvalid));
    };
    signal.addEventListener('abort', abort, { once: true });
    reader.readAsDataURL(file);
  });
}

/** Serialize bounded uploads; a failed or cancelled batch never inserts partial Markdown. */
export async function storeImages(files: File[], context: DocumentImages, signal: AbortSignal) {
  validateImages(files);
  const sources: string[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    const base64 = await read(file, signal);
    sources.push(await context.store(base64, signal));
  }
  return sources;
}
