import { MAX_SEGMENT_BYTES } from '../shared/branch';

// Keep the preview consistent with branch::segment. Creation is always validated by the Worker.
export function creationFieldError(input: string, prefix = '') {
  const value = input.trim();
  if (!value) return;
  if (new TextEncoder().encode(prefix + value).length > MAX_SEGMENT_BYTES) return 'deskTitleLong';
  if (
    /^[.]|[.]$|[\p{Cc}<>:"/\\|?*]/u.test(value) ||
    /^(?:con|aux|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  )
    return 'invalidCreationPart';
}
