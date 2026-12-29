import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';
import { imageBase64 } from '../shared/images';
import type { DocumentDraft } from './drafts';

export const stagedImage = /devdoc-draft\/[a-f0-9]{32}\.(?:png|jpg|gif|webp)/g;

export function raster(base64: string) {
  const bytes = atob(imageBase64(base64));
  const ext = bytes.startsWith('\x89PNG\r\n\x1a\n')
    ? 'png'
    : bytes.startsWith('\xff\xd8\xff')
      ? 'jpg'
      : bytes.startsWith('GIF87a') || bytes.startsWith('GIF89a')
        ? 'gif'
        : bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP'
          ? 'webp'
          : '';
  if (!ext) throw new AppError(workspaceErrors.imageInvalid);
  return { bytes, ext };
}

export async function stageImage(base64: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const { ext } = raster(base64);
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  return 'devdoc-draft/' + id + '.' + ext;
}

export function referencedImages(draft: DocumentDraft) {
  const result: Record<string, string> = {};
  for (const source of new Set(draft.text.match(stagedImage))) {
    const bytes = draft.images?.[source];
    if (bytes) result[source] = bytes;
  }
  return Object.keys(result).length ? result : undefined;
}
