import { count, invalid, object, textValue } from './agentValues';
import { parseJob } from './agentJobs';
import { solutionList, type SolutionTarget } from './solution';
import { parseReviewRequest, type ReviewRequest } from './codeReview';
import { proofGroups, ruleCodes } from './ruleEvidence';

export const CODING_RECIPE = 'coding.v1';
export const STEP_LIMIT = 128;
export const FILE_LIMIT = 32;
export const CHANGE_BYTES = 384 * 1024;
export interface CodingSelection {
  revision: number;
  version: string;
  selected: string[];
  paths: string[];
  resume: string | null;
}
export type CodingCommand = SolutionTarget & { operation: 'coding' } & (
    | { action: 'inspect' }
    | { action: 'review'; request: ReviewRequest }
    | (CodingSelection &
        (
          | { action: 'preview' }
          | { action: 'start'; ticket: string; key: string; approved: true; checks: true }
        ))
  );
function digest(raw: unknown) {
  const v = textValue(raw);
  return /^[0-9a-f]{64}$/.test(v) ? v : invalid();
}
function ids(raw: unknown) {
  const items = solutionList(raw, STEP_LIMIT).map(digest);
  if (!items.length || new Set(items).size !== items.length) return invalid();
  return items;
}
export function parseCodingCommand(input: Record<string, unknown>): CodingCommand {
  const fields = 'operation workspaceId directory path expectedProjectPath action';
  const base = {
    operation: 'coding' as const,
    workspaceId: textValue(input.workspaceId, 4096),
    directory: textValue(input.directory, 4096),
    path: textValue(input.path, 4096),
    expectedProjectPath: textValue(input.expectedProjectPath, 4096),
  };
  if (input.action === 'inspect') {
    object(input, fields);
    return { ...base, action: 'inspect' };
  }
  if (input.action === 'review') {
    object(input, fields + ' request');
    return { ...base, action: 'review', request: parseReviewRequest(input.request) };
  }
  const keys = fields + ' revision version selected paths resume';
  const paths = solutionList(input.paths, FILE_LIMIT);
  if (!paths.length || new Set(paths.map((p) => p.toLowerCase())).size !== paths.length)
    return invalid();
  const selection = {
    ...base,
    revision: count(input.revision) || invalid(),
    version: digest(input.version),
    selected: ids(input.selected),
    paths,
    resume: input.resume === null ? null : textValue(input.resume),
  };
  if (input.action === 'preview') {
    object(input, keys);
    return { ...selection, action: 'preview' };
  }
  object(input, keys + ' ticket key approved checks');
  if (input.action !== 'start' || input.approved !== true || input.checks !== true)
    return invalid();
  return {
    ...selection,
    action: 'start',
    ticket: digest(input.ticket),
    key: textValue(input.key),
    approved: true,
    checks: true,
  };
}
export function manifest(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const pairs = Object.entries(raw);
  if (!pairs.length || pairs.length > FILE_LIMIT) return invalid();
  return Object.fromEntries(
    pairs.map(([p, h]) => [textValue(p, 512), h === null ? null : digest(h)] as const),
  );
}
export function parsePreview(raw: unknown) {
  const v = object(raw, 'ticket order completed backend files skill');
  return {
    ticket: digest(v.ticket),
    skill: v.skill === null ? null : textValue(v.skill),
    order: ids(v.order),
    completed: count(v.completed, STEP_LIMIT),
    backend: textValue(v.backend),
    files: manifest(v.files),
  };
}
export type CodingPreview = ReturnType<typeof parsePreview>;
export function parseRun(raw: unknown) {
  const r = object(raw, 'spec order files steps started updated');
  const s = object(r.spec, 'revision version policy backend selected files resume');
  const order = ids(r.order);
  const allowed = manifest(s.files);
  if (
    !Array.isArray(r.steps) ||
    !Array.isArray(r.files) ||
    r.steps.length > order.length ||
    r.files.length > FILE_LIMIT
  )
    return invalid();
  const files = r.files.map((f: unknown) => {
    const v = object(f, 'path before after'),
      path = textValue(v.path, 512);
    if (!Object.hasOwn(allowed, path) || (v.before !== null && typeof v.before !== 'string'))
      return invalid();
    return { path, before: v.before, after: textValue(v.after, CHANGE_BYTES) };
  });
  const steps = r.steps.map((item: unknown, i) => {
    const v = object(item, 'task paths summary codes groups digest tokens');
    const codes = ruleCodes(v.codes),
      paths = solutionList(v.paths, FILE_LIMIT);
    if (v.task !== order[i] || !paths.length || paths.some((p) => !Object.hasOwn(allowed, p)))
      return invalid();
    return {
      task: order[i],
      paths,
      summary: textValue(v.summary, 2048),
      codes,
      groups: proofGroups(v.groups),
      digest: digest(v.digest),
      tokens: v.tokens === null ? null : count(v.tokens),
    };
  });
  return {
    order,
    files,
    steps,
    started: count(r.started, Number.MAX_SAFE_INTEGER),
    updated: count(r.updated, Number.MAX_SAFE_INTEGER),
    spec: {
      revision: count(s.revision),
      version: digest(s.version),
      policy: digest(s.policy),
      backend: textValue(s.backend),
      selected: ids(s.selected),
      files: allowed,
      resume: s.resume === null ? null : textValue(s.resume),
    },
  };
}
export function parseCodingState(raw: unknown, wire = false) {
  const v = object(raw, wire ? 'kind job data' : 'job data');
  if ((wire && v.kind !== 'coding') || (v.job === null) !== (v.data === null)) return invalid();
  if (v.job === null) return null;
  return {
    job: parseJob(v.job),
    data: parseRun(wire ? JSON.parse(textValue(v.data, 512 * 1024)) : v.data),
  };
}
export type CodingState = NonNullable<ReturnType<typeof parseCodingState>>;
