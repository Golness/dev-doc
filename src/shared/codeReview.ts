import { count, flag, invalid, object, textValue } from './agentValues';
import { parseJob } from './agentJobs';
import { isCode } from './ruleCatalog';
import { proofGroup, ruleCodes, ruleCoverage } from './ruleEvidence';

export const REVIEW_RECIPE = 'review.v1';
export const REPAIR_RECIPE = 'repair.v1';
export const REVIEW_LIMIT = 5;
const CANDIDATE_LIMIT = 128;
export const roleNames = [
  'reviewScope',
  'reviewImplementation',
  'reviewRisk',
  'reviewTests',
  'reviewDelivery',
] as const;
const MAX_FINDINGS = 64;
export type Decision = 'resolve' | 'dismiss' | 'reply' | 'defer';
export type Side = 'before' | 'after';
export type Level = 'block' | 'question' | 'suggestion';
export interface Anchor {
  task: string;
  path: string;
  side: Side;
  line: number;
}
export interface Finding {
  anchor: Anchor;
  level: Level;
  message: string;
}
interface Target {
  run: string;
  stamp: string;
}
export type ReviewRequest =
  | { action: 'view'; run: string; version: number }
  | (Target &
      (
        | { action: 'note'; finding: Finding }
        | { action: 'decide'; issue: number; decision: Decision; text: string }
        | { action: 'preview'; issue: number }
        | { action: 'start'; issue: number; ticket: string; key: string; approved: true }
      ));
function digest(v: unknown) {
  const value = textValue(v);
  return /^[a-f0-9]{64}$/.test(value) ? value : invalid();
}
function id(v: unknown) {
  return count(v, MAX_FINDINGS) || invalid();
}
function version(v: unknown) {
  return count(v, CANDIDATE_LIMIT) || invalid();
}
function list<T>(v: unknown, n: number, parse: (raw: unknown) => T) {
  if (!Array.isArray(v) || v.length > n) return invalid();
  return v.map((x: unknown) => parse(x));
}
function anchor(raw: unknown): Anchor {
  const v = object(raw, 'task path side line');
  if (v.side !== 'before' && v.side !== 'after') return invalid();
  return {
    task: digest(v.task),
    path: textValue(v.path, 512),
    side: v.side,
    line: count(v.line) || invalid(),
  };
}
function finding(raw: unknown): Finding {
  const v = object(raw, 'anchor level message');
  if (v.level !== 'block' && v.level !== 'question' && v.level !== 'suggestion') return invalid();
  return { anchor: anchor(v.anchor), level: v.level, message: textValue(v.message, 2048) };
}
function decision(raw: unknown): Decision {
  if (raw === 'resolve' || raw === 'dismiss' || raw === 'reply' || raw === 'defer') return raw;
  return invalid();
}
export function parseReviewRequest(raw: unknown): ReviewRequest {
  if (!raw || typeof raw !== 'object' || !('action' in raw)) return invalid();
  const action = raw.action;
  if (action === 'view') {
    const v = object(raw, 'action run version');
    return { action, run: textValue(v.run), version: count(v.version, CANDIDATE_LIMIT) };
  }
  const fields =
    action === 'note'
      ? 'finding'
      : action === 'decide'
        ? 'issue decision text'
        : action === 'start'
          ? 'issue ticket key approved'
          : 'issue';
  const v = object(raw, 'action run stamp ' + fields);
  const base = { run: textValue(v.run), stamp: digest(v.stamp) };
  if (action === 'note') return { ...base, action, finding: finding(v.finding) };
  if (action === 'decide')
    return {
      ...base,
      action,
      issue: id(v.issue),
      text: textValue(v.text, 2048),
      decision: decision(v.decision),
    };
  const issue = count(v.issue, MAX_FINDINGS);
  if (action === 'preview') return { ...base, action, issue };
  if (action !== 'start' || v.approved !== true) return invalid();
  return {
    ...base,
    action,
    issue,
    ticket: digest(v.ticket),
    approved: true,
    key: textValue(v.key),
  };
}
export function parseReviewPreview(raw: unknown) {
  const v = object(raw, 'ticket backend skill');
  return {
    ticket: digest(v.ticket),
    backend: textValue(v.backend),
    skill: v.skill === null ? null : textValue(v.skill),
  };
}
function proof(raw: unknown) {
  const v = object(raw, 'anchor detail');
  return { anchor: anchor(v.anchor), detail: textValue(v.detail, 2048) };
}
function assessment(v: Record<string, unknown>) {
  const covered = list(v.covered, 4096, (n) => count(n, 4096) || invalid());
  if (new Set(covered).size !== covered.length) return invalid();
  return {
    role: count(v.role, 5) || invalid(),
    covered,
    exceptions: list(v.exceptions, 4096, (raw) => {
      const e = object(raw, 'group code verdict detail');
      if (
        !isCode(e.code) ||
        (e.verdict !== 'outside' &&
          e.verdict !== 'violation' &&
          e.verdict !== 'missing' &&
          e.verdict !== 'triggered')
      )
        return invalid();
      return {
        group: count(e.group, 4096) || invalid(),
        code: e.code,
        verdict: e.verdict,
        detail: textValue(e.detail, 2048),
      };
    }),
  };
}
export function parseReport(raw: unknown) {
  const v = object(raw, 'role covered exceptions summary checks findings followup');
  return {
    summary: textValue(v.summary, 2048),
    ...assessment(v),
    checks: list(v.checks, 128, proof),
    findings: list(v.findings, MAX_FINDINGS, finding),
    followup: list(v.followup, MAX_FINDINGS, (x) => {
      const f = object(x, 'issue fixed detail');
      return { issue: id(f.issue), fixed: flag(f.fixed), detail: textValue(f.detail, 2048) };
    }),
  };
}
function receipt(v: Record<string, unknown>) {
  const codes = ruleCodes(v.codes);
  if (!codes.every(isCode)) return invalid();
  return {
    backend: textValue(v.backend),
    summary: textValue(v.summary, 2048),
    tokens: v.tokens === null ? null : count(v.tokens),
    codes,
  };
}
export function thread(raw: unknown) {
  const v = object(raw, 'finding manual origin events');
  return {
    manual: flag(v.manual),
    finding: finding(v.finding),
    origin: version(v.origin),
    events: list(v.events, 4096, (x) => {
      const e = object(x, 'action text version');
      return {
        action: e.action === 'fixed' || e.action === 'recheck' ? e.action : decision(e.action),
        text: textValue(e.text, 2048),
        version: version(e.version),
      };
    }),
  };
}
export function isOpen(t: ReturnType<typeof thread>) {
  return !t.events.some((e) => ['fixed', 'dismiss', 'resolve', 'defer'].includes(e.action));
}
export function parseReview(raw: unknown, wire = false) {
  const v = object(raw, wire ? 'kind job data' : 'job data');
  if (wire && v.kind !== 'coding') return invalid();
  const d = object(
    wire ? JSON.parse(textValue(v.data, 640 * 1024)) : v.data,
    'version latest stamp rounds coverage issue page',
  );
  const coverage = ruleCoverage(d.coverage);
  const p = object(d.page, 'files threads report repair groups');
  const groups = list(p.groups, 4096, (x) => {
    const a = object(x, 'task proof');
    return { task: digest(a.task), proof: proofGroup(a.proof) };
  });
  const report =
    p.report === null ? null : object(p.report, 'backend summary checks tokens codes reviews');
  const reviews = report
    ? list(report.reviews, REVIEW_LIMIT, (r) => {
        const role = object(r, 'role summary covered exceptions read');
        const read = list(role.read, 4096, (n) => count(n, 4095));
        if (
          new Set(read).size !== read.length ||
          !Array.isArray(report.codes) ||
          read.some((n) => !Array.isArray(report.codes) || n >= report.codes.length)
        )
          return invalid();
        return { ...assessment(role), read, summary: textValue(role.summary, 2048) };
      })
    : [];
  if (
    reviews.length !== d.rounds ||
    reviews.some((r, i) => r.role !== i + 1 || r.covered.some((n) => !groups[n - 1]))
  )
    return invalid();
  const repair = p.repair === null ? null : object(p.repair, 'backend summary issue tokens codes');
  const files = list(p.files, 32, (x) => {
    const f = object(x, 'path before after');
    if (f.before !== null && typeof f.before !== 'string') return invalid();
    return {
      path: textValue(f.path, 512),
      before: f.before,
      after: textValue(f.after, 384 * 1024),
    };
  });
  if (
    !files.length ||
    version(d.version) > version(d.latest) ||
    (v.job === null) !== (d.issue === null)
  )
    return invalid();
  return {
    job: v.job === null ? null : parseJob(v.job),
    data: {
      version: version(d.version),
      latest: version(d.latest),
      coverage,
      rounds: count(d.rounds, REVIEW_LIMIT),
      stamp: digest(d.stamp),
      issue: d.issue === null ? null : count(d.issue, MAX_FINDINGS),
      page: {
        files,
        groups,
        threads: list(p.threads, MAX_FINDINGS, thread),
        report: report && { ...receipt(report), reviews, checks: list(report.checks, 128, proof) },
        repair: repair && { ...receipt(repair), issue: id(repair.issue) },
      },
    },
  };
}
export type ReviewState = ReturnType<typeof parseReview>;
