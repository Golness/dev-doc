import { AGENT_DETAIL_LIMIT } from '../../shared/agentRun';
import { AppError } from '../../shared/errors';

const MAX_PROVIDER_DETAIL_CHARS = 8192;

/** Keep upstream error fields, never serialize the thrown object, headers or request. */
function cleanMessage(message: string) {
  const start = message.indexOf('{');
  if (start >= 0) {
    const prefix = message.slice(0, start);
    try {
      const body: unknown = JSON.parse(message.slice(start));
      const fields = new Set([
        'message',
        'type',
        'code',
        'param',
        'status',
        'request_id',
        'error',
        'detail',
        'description',
      ]);
      const filtered = JSON.stringify(body, (key, value: unknown) => {
        if (value === body) return value;
        if (!fields.has(key)) return undefined;
        return key === 'error' || typeof value !== 'object' || value === null ? value : undefined;
      });
      message = prefix + filtered;
    } catch {
      // Malformed or truncated JSON may include a full request payload.
      message = prefix + '[…]';
    }
  }
  return message
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\n\s*at\s+[\s\S]*/g, '')
    .replace(
      /\b(?:authorization|cookie|x-api-key|api[_ -]?key|(?:access|refresh)[_ -]?token|token|password|secret|prompt|request(?:[_ -]?body)?|headers?|payload|messages|credentials?)["']?\s*[:=]\s*[\s\S]*/gi,
      '[redacted]',
    )
    .replace(/\b(?:bearer|basic)\s+[^\s"',;]+|\b(?:sk|rk)-[\w.-]+/gi, '[redacted]')
    .replace(
      /(?:https?|file):\/\/[^\s"']+|(?:[a-z]:[\\/]|\\\\)[^\n"']+|(?:^|\s)\/(?:home|Users|var|tmp|etc|root)\/[^\n"']+/gi,
      '[redacted]',
    )
    .trim();
}

export function diagnostic(error: unknown): string | undefined {
  try {
    if (typeof error === 'string') error = { message: error };
    if (!error || typeof error !== 'object' || error instanceof AppError) return;
    if (!('message' in error) || typeof error.message !== 'string') return;
    const message = cleanMessage(error.message.slice(0, MAX_PROVIDER_DETAIL_CHARS));
    if (!message || /^AGENT_[A-Z_]+$/.test(message)) return;
    const code =
      'code' in error && typeof error.code === 'string' && /^[A-Za-z][\w.-]{0,63}$/.test(error.code)
        ? cleanMessage(error.code)
        : '';
    const status =
      'status' in error &&
      typeof error.status === 'number' &&
      Number.isInteger(error.status) &&
      error.status >= 100 &&
      error.status <= 599
        ? 'HTTP ' + error.status
        : '';
    const title = [code, status].filter(Boolean).join(' · ');
    const text = title ? title + '\n' + message : message;
    return text.length > AGENT_DETAIL_LIMIT ? text.slice(0, AGENT_DETAIL_LIMIT - 1) + '…' : text;
  } catch {
    // A provider's error accessor must never interfere with cleanup.
    return;
  }
}
