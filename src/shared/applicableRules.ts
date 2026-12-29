import { parseIdentity, type ProjectRules } from './ruleProject';
import { parseRevision, parseBasis, type RuleBasis } from './ruleBasis';
import { maxQuoteLength, parseDiagnostics, type RuleDiagnostics } from './ruleDiagnostics';
import { AppError } from './errors';
import { transportErrors } from './errors/transport';
import { fields, record } from './commandFields';
import { codes, isCode } from './ruleCatalog';
import { parseStandards, type StandardsSnapshot } from './openviking';

function bad(): never {
  throw new AppError(transportErrors.invalidResponse, 502);
}
function parseVerification(value: unknown) {
  switch (value) {
    case 'missing':
    case 'stale':
    case 'verified':
    case 'pending':
      return value;
    default:
      return bad();
  }
}
function parseDecision(raw: unknown) {
  if (raw === null) return null;
  const v = record(raw);
  fields(v, ['token', 'library', 'document', 'fingerprint', 'add', 'remove', 'review']);
  const add = codes(v.add),
    remove = codes(v.remove),
    review = codes(v.review);
  if (!add.length && !remove.length && !review.length) bad();
  codes([...add, ...remove]);
  return {
    token: parseRevision(v.token),
    library: parseRevision(v.library),
    document: parseRevision(v.document),
    fingerprint: parseRevision(v.fingerprint),
    add,
    remove,
    review,
  };
}
export function parseSelection(raw: unknown) {
  const v = record(raw);
  fields(v, [
    'kind',
    'initialized',
    'fingerprint',
    'requirement',
    'design',
    'identity',
    'documentRevision',
    'selected',
    'added',
    'excluded',
    'pending',
    'verification',
    'revision',
  ]);
  if (
    v.kind !== 'applicableRules' ||
    typeof v.initialized !== 'boolean' ||
    typeof v.requirement !== 'string' ||
    typeof v.design !== 'string'
  )
    bad();
  const verification = parseVerification(v.verification);
  const pending = parseDecision(v.pending);
  if (
    (verification === 'pending') !== (pending?.document === v.documentRevision) ||
    (verification === 'verified' && (!v.initialized || !v.fingerprint || pending))
  )
    bad();
  return {
    verification,
    pending,
    initialized: v.initialized,
    fingerprint: v.fingerprint === null ? null : parseRevision(v.fingerprint),
    requirement: v.requirement,
    design: v.design,
    revision: parseRevision(v.revision),
    identity: parseIdentity(v.identity),
    documentRevision: parseRevision(v.documentRevision),
    selected: codes(v.selected),
    added: codes(v.added),
    excluded: codes(v.excluded),
  };
}
export type Selection = ReturnType<typeof parseSelection> & ProjectRules;
export interface RuleReview {
  revision: string;
  libraryRevision: string;
  model: string[];
  token?: string;
}
function parseReview(raw: unknown): RuleReview {
  const data = record(raw);
  fields(data, ['revision', 'libraryRevision', 'model', 'token']);
  const { revision, libraryRevision } = data;
  if (
    typeof revision !== 'string' ||
    typeof libraryRevision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(revision) ||
    !/^[a-f0-9]{64}$/.test(libraryRevision)
  )
    bad();
  return {
    ...(data.token === undefined ? {} : { token: parseRevision(data.token) }),
    revision,
    libraryRevision,
    model: codes(data.model),
  };
}
function parseDifference(raw: unknown) {
  const v = record(raw);
  fields(v, ['token', 'add', 'remove']);
  const add = codes(v.add),
    remove = codes(v.remove);
  if (!add.length && !remove.length) bad();
  codes([...add, ...remove]);
  return { token: parseRevision(v.token), add, remove };
}
export interface RulePage {
  /** Current project requirements intersected with the linked IDs, independent of run history. */
  required?: string[];
  displayUnavailable?: true;
  verification?: ReturnType<typeof parseVerification>;
  difference?: ReturnType<typeof parseDifference>;
  reused?: boolean;
  basis?: RuleBasis;
  review?: RuleReview;
  selected: string[];
  added: string[];
  snapshot: StandardsSnapshot | null;
  evidence: { id: string; quote: string; reason: string }[];
  diagnostics?: RuleDiagnostics;
  warning:
    | 'unavailable'
    | 'incomplete'
    | 'expired'
    | 'noScope'
    | 'noDocument'
    | 'fallback'
    | 'limited'
    | null;
}
export function needsRuleReview(
  page: Pick<RulePage, 'review' | 'difference'> & { warning?: RulePage['warning'] },
) {
  return !!(page.warning || page.review || page.difference);
}
export interface RuleDisplay {
  library: string;
  rows: RuleBasis['rows'];
  stats: NonNullable<RuleBasis['stats']>;
  evidence: RulePage['evidence'];
}

function parseEvidence(value: unknown): RulePage['evidence'] {
  if (!Array.isArray(value) || value.length > 4096) bad();
  return value.map((raw: unknown) => {
    const e = record(raw);
    fields(e, ['id', 'quote', 'reason']);
    if (
      !isCode(e.id) ||
      typeof e.quote !== 'string' ||
      typeof e.reason !== 'string' ||
      e.quote.length > maxQuoteLength ||
      e.reason.length > 240
    )
      bad();
    return { id: e.id, quote: e.quote, reason: e.reason };
  });
}

/** Only the page can overlay a projection onto the current, independently resolved scope. */
export function parseRuleDisplay(raw: unknown, basis: RuleBasis, library: string) {
  const reply = record(raw);
  fields(reply, ['kind', 'display']);
  if (reply.kind !== 'ruleDisplay') bad();
  if (reply.display === null) return null;
  const v = record(reply.display);
  fields(v, ['library', 'rows', 'stats', 'evidence']);
  if (parseRevision(v.library) !== library || v.stats === undefined) bad();
  return {
    basis: parseBasis({ ...basis, run: true, rows: v.rows, stats: v.stats }),
    evidence: parseEvidence(v.evidence),
  };
}

export function parseRulePage(raw: unknown): RulePage {
  const v = record(raw);
  fields(v, [
    'selected',
    'displayUnavailable',
    'required',
    'added',
    'snapshot',
    'evidence',
    'warning',
    'diagnostics',
    'review',
    'basis',
    'verification',
    'difference',
    'reused',
  ]);
  const warning = v.warning;
  if (v.displayUnavailable !== undefined && v.displayUnavailable !== true) bad();
  const review = v.review === undefined ? undefined : parseReview(v.review);
  if (review && warning !== null && warning !== 'fallback' && warning !== 'limited') bad();
  if (v.reused !== undefined && typeof v.reused !== 'boolean') bad();
  if (
    warning !== null &&
    warning !== 'unavailable' &&
    warning !== 'incomplete' &&
    warning !== 'expired' &&
    warning !== 'noScope' &&
    warning !== 'noDocument' &&
    warning !== 'fallback' &&
    warning !== 'limited'
  )
    bad();
  const diagnostics = v.diagnostics === undefined ? undefined : parseDiagnostics(v.diagnostics);
  if (
    diagnostics &&
    ('libraryError' in diagnostics
      ? warning !== 'unavailable'
      : warning !== null && warning !== 'fallback' && warning !== 'limited')
  )
    bad();
  const evidence = parseEvidence(v.evidence);
  const selected = codes(v.selected);
  const required = v.required === undefined ? undefined : codes(v.required);
  if (required) {
    const linked = new Set(selected);
    if (required.some((id) => !linked.has(id))) bad();
  }
  return {
    ...(v.displayUnavailable === true ? { displayUnavailable: true } : {}),
    selected,
    ...(required && { required }),
    added: codes(v.added),
    ...(v.verification === undefined ? {} : { verification: parseVerification(v.verification) }),
    ...(v.reused === true ? { reused: true } : {}),
    ...(v.difference === undefined ? {} : { difference: parseDifference(v.difference) }),
    snapshot: v.snapshot === null ? null : parseStandards(v.snapshot),
    evidence,
    ...(v.basis === undefined ? {} : { basis: parseBasis(v.basis) }),
    ...(review ? { review } : {}),
    warning,
    ...(diagnostics ? { diagnostics } : {}),
  };
}
