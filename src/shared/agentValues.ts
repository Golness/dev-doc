import { AppError } from './errors';
import { agentErrors } from './errors/agent';

export const AGENT_IDENTIFIER_BYTES = 256;

export function invalid(): never {
  throw new AppError(agentErrors.invalid);
}
export function object(value: unknown, shape: string) {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return invalid();
  const keys = shape.split(' ');
  if (Object.keys(value).length !== keys.length || !keys.every((k) => Object.hasOwn(value, k)))
    return invalid();
  return value as Record<string, unknown>;
}
export function textValue(value: unknown, max: number = AGENT_IDENTIFIER_BYTES) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    new TextEncoder().encode(value).byteLength > max
  )
    return invalid();
  return value;
}
export function count(value: unknown, max = 0xffff_ffff) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    return invalid();
  return value;
}
export function flag(value: unknown) {
  return typeof value === 'boolean' ? value : invalid();
}
