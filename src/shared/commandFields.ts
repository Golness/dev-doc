import { AppError } from './errors';
import { transportErrors } from './errors/transport';
import { MAX_WORKSPACE_FIELD_BYTES } from './protocol';

/** Reject null, arrays and primitives; this does not validate individual fields. */
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(transportErrors.invalidInput);
  }
  return value as Record<string, unknown>;
}

/** Require nonempty text within 4096 UTF-8 bytes; domain/path validation follows in Rust. */
export function string(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    new TextEncoder().encode(value).length > MAX_WORKSPACE_FIELD_BYTES
  ) {
    throw new AppError(transportErrors.invalidInput);
  }
  return value;
}

/** Reject unexpected keys; callers must separately validate required values. */
export function fields(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw new AppError(transportErrors.invalidInput);
  }
}
