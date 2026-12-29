import { validSkill } from './prompts';
import { ovErrors } from './errors/ov';
import { agentErrors, runErrors } from './errors/agent';
import { AppError } from './errors';
import { transportErrors } from './errors/transport';
import { isCode } from './ruleCatalog';
import { fields, record } from './commandFields';

export const maxEvidenceIds = 3;
export const fragmentLength = 200;
// Each code point can use two UTF-16 units. The separator is not part of either excerpt.
export const maxQuoteLength = maxEvidenceIds * (fragmentLength * 2 + 3);

const reasons = [
  'NOT_READ',
  'UNDECIDED',
  'SEARCH_FAILED',
  'INPUT_LIMIT',
  'JSON_INVALID',
  'RESULT_SHAPE',
  'RULE_ID',
  'DUPLICATE_RULE',
  'EVIDENCE_ID',
  'REASON',
  'FAILED',
  agentErrors.unavailable,
  agentErrors.parent,
  agentErrors.modelUnavailable,
  agentErrors.catalogUnavailable,
  ...Object.values(runErrors),
] as const;
export type RuleIssueCode = (typeof reasons)[number];

export function isIssueCode(code: unknown): code is RuleIssueCode {
  return typeof code === 'string' && reasons.some((value) => value === code);
}

export interface RuleIssue {
  code: RuleIssueCode;
  line?: number;
  column?: number;
  rule?: string;
  httpStatus?: number;
}
const libraryErrors = [
  ovErrors.auth,
  ovErrors.unavailable,
  ovErrors.timeout,
  ovErrors.notConfigured,
  ovErrors.sourceUnavailable,
  ovErrors.invalidResponse,
  ovErrors.upstream,
  ovErrors.targetChanged,
  ovErrors.responseTooLarge,
  ovErrors.busy,
  ovErrors.notReady,
  ovErrors.identityMismatch,
  transportErrors.invalidResponse,
] as const;
export function isLibraryError(value: unknown): value is (typeof libraryErrors)[number] {
  return libraryErrors.some((code) => code === value);
}

export type RuleDiagnostics =
  | { libraryError: (typeof libraryErrors)[number] }
  | {
      unchecked?: number;
      confirmed: number;
      issues: RuleIssue[];
      missingSkill?: string;
    };

function bounded(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
}
function invalid(): never {
  throw new AppError(transportErrors.invalidResponse, 502);
}

/** No provider text, prompts or document excerpts are accepted as diagnostic fields. */
export function parseDiagnostics(raw: unknown): RuleDiagnostics {
  const v = record(raw);
  if ('libraryError' in v) {
    fields(v, ['libraryError']);
    if (!isLibraryError(v.libraryError)) invalid();
    return { libraryError: v.libraryError };
  }
  fields(v, ['unchecked', 'confirmed', 'issues', 'missingSkill']);
  const { missingSkill } = v;
  if (missingSkill !== undefined && !validSkill(missingSkill)) invalid();
  if (
    (v.unchecked !== undefined && !bounded(v.unchecked, 0, 4096)) ||
    !bounded(v.confirmed, 0, 4096) ||
    !Array.isArray(v.issues) ||
    (!v.issues.length && !missingSkill) ||
    v.issues.length > 32
  )
    invalid();
  const issues = v.issues.map((raw: unknown): RuleIssue => {
    const item = record(raw);
    fields(item, ['code', 'rule', 'line', 'column', 'httpStatus']);
    const { code, rule, line, column, httpStatus } = item;
    if (
      !isIssueCode(code) ||
      (rule !== undefined && !isCode(rule)) ||
      (line !== undefined && !bounded(line, 1, 262145)) ||
      (column !== undefined && (!line || !bounded(column, 1, 262145))) ||
      (httpStatus !== undefined && !bounded(httpStatus, 400, 599))
    )
      invalid();
    return { code, rule, line, column, httpStatus };
  });
  return {
    ...(v.unchecked === undefined ? {} : { unchecked: v.unchecked }),
    confirmed: v.confirmed,
    issues,
    ...(missingSkill ? { missingSkill } : {}),
  };
}
