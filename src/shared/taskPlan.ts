import { object, textValue, count, flag, invalid } from './agentValues';
import { parseJob } from './agentJobs';
import {
  parseBaseline,
  parseSourceEvidence,
  solutionList,
  parseSolutionCommand,
  type SolutionTarget,
  type SourceEvidence,
  SOLUTION_BYTES,
} from './solution';
import { isCode } from './ruleCatalog';
export const TASK_RECIPE = 'task-plan.v1';
export const TASK_LIMIT = 128;
export interface CodingTask {
  id: string;
  title: string;
  goal: string;
  scope: string;
  acceptance: string;
  coordination: string;
  points: number[];
  sections: number[];
  sources: number[];
  codes: string[];
  dependsOn: string[];
}
export interface PlanPoint {
  title: string;
  lines: number[];
}
export interface PlanSection {
  title: string;
  line: number;
}
export interface TaskPlan {
  anchors?: string[];
  reference: string;
  version: string;
  head: string;
  branch: string;
  backend: string;
  roots: string[];
  tokens: number | null;
  codes: string[];
  batch: string[];
  suspects: { code: string; source: number; reason: string }[];
  library: string;
  supplemental: string[];
  rulesRevision: string;
  base: number;
  points: PlanPoint[];
  sections: PlanSection[];
  evidence: SourceEvidence[];
  tasks: CodingTask[];
}
export type TaskPlanCommand = SolutionTarget & { operation: 'taskPlan' } & (
    | { action: 'inspect'; history?: number }
    | { action: 'evidence'; revision: number; source: number; history?: number }
    | { action: 'approve'; version: string }
    | {
        action: 'generate';
        version: string;
        revision: number;
        key: string;
        approved: true;
        backend: string;
        roots: string[];
      }
    | { action: 'save'; version: string; revision: number; tasks: CodingTask[] }
    | { action: 'confirm' | 'revise'; version: string; revision: number }
    | { action: 'keep' | 'replace'; version: string; revision: number; id: string }
  );
function list<T>(raw: unknown, parse: (v: unknown) => T, max = TASK_LIMIT): T[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > max) return invalid();
  return raw.map(parse);
}
function unique<T>(items: T[]) {
  if (new Set(items).size !== items.length) return invalid();
  return items;
}
function indices(raw: unknown, max = TASK_LIMIT) {
  return unique(list(raw, (v) => count(v, max) || invalid(), max));
}
function digest(v: unknown) {
  if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) return invalid();
  return v;
}
function codes(raw: unknown) {
  const result = unique(solutionList(raw));
  if (!result.every(isCode)) return invalid();
  return result;
}
function taskRef(v: unknown) {
  const id = textValue(v, 128);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return invalid();
  return id;
}
function parseTask(raw: unknown): CodingTask {
  const v = object(
    raw,
    'id title goal scope acceptance coordination points sections sources codes dependsOn',
  );
  return {
    id: taskRef(v.id),
    title: textValue(v.title, 384),
    goal: textValue(v.goal, 4096),
    scope: textValue(v.scope, 4096),
    acceptance: textValue(v.acceptance, 4096),
    coordination: v.coordination === '' ? '' : textValue(v.coordination, 4096),
    points: indices(v.points),
    sections: indices(v.sections),
    sources: indices(v.sources, 256),
    codes: codes(v.codes),
    dependsOn: unique(solutionList(v.dependsOn, TASK_LIMIT).map(taskRef)),
  };
}
function parseTasks(raw: unknown) {
  const tasks = list(raw, parseTask);
  unique(tasks.map((t) => t.id));
  return tasks;
}
function parsePoints(raw: unknown) {
  return list(raw, (item) => {
    const v = object(item, 'title lines');
    return {
      title: textValue(v.title, 384),
      lines: unique(list(v.lines, (n) => count(n) || invalid())),
    };
  });
}
function assignment(v: Record<string, unknown>) {
  if (!Array.isArray(v.suspects) || v.suspects.length > 4096) return invalid();
  const suspects = v.suspects.map((row: unknown) => {
    const item = object(row, 'code source reason');
    if (!isCode(item.code)) return invalid();
    return {
      code: item.code,
      source: count(item.source, 256) || invalid(),
      reason: textValue(item.reason, 512),
    };
  });
  const batch = codes(v.batch);
  unique([...batch, ...suspects.map((s) => s.code)]);
  return { batch, suspects };
}
export function ruleGaps(plan: TaskPlan) {
  const assigned = new Set([
    ...plan.batch,
    ...plan.suspects.map((s) => s.code),
    ...plan.tasks.flatMap((t) => t.codes),
  ]);
  return plan.codes.filter((c) => !assigned.has(c));
}
export function parseSplit(raw: unknown) {
  const v = object(raw, 'points tasks batch suspects');
  return { ...assignment(v), points: parsePoints(v.points), tasks: parseTasks(v.tasks) };
}
export function parseTaskPlan(raw: unknown): TaskPlan {
  const anchored = !!raw && typeof raw === 'object' && Object.hasOwn(raw, 'anchors');
  const v = object(
    raw,
    'reference version head branch backend roots tokens codes batch suspects supplemental library rulesRevision base points sections evidence tasks' +
      (anchored ? ' anchors' : ''),
  );
  const evidence = list(v.evidence, parseSourceEvidence, 256);
  const sections = list(v.sections, (item) => {
    const s = object(item, 'title line');
    return { title: textValue(s.title, 4096), line: count(s.line) || invalid() };
  });
  const tasks = parseTasks(v.tasks);
  const head = textValue(v.head),
    roots = solutionList(v.roots, 32);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || !roots.length) return invalid();
  const plan = {
    ...(anchored ? { anchors: list(v.anchors, digest, 257) } : {}),
    reference: textValue(v.reference),
    version: digest(v.version),
    head,
    roots,
    branch: textValue(v.branch, 4096),
    backend: textValue(v.backend),
    tokens: v.tokens === null ? null : count(v.tokens),
    codes: codes(v.codes),
    ...assignment(v),
    supplemental: unique(solutionList(v.supplemental).map(digest)),
    library: digest(v.library),
    rulesRevision: digest(v.rulesRevision),
    base: count(v.base),
    points: parsePoints(v.points),
    sections,
    evidence,
    tasks,
  };
  if (
    plan.batch.some((c) => !plan.codes.includes(c)) ||
    plan.suspects.some((s) => !plan.codes.includes(s.code) || !plan.evidence[s.source - 1])
  )
    return invalid();
  if (plan.anchors && plan.anchors.length !== plan.points.length + plan.sections.length + 1)
    return invalid();
  if (tasks.some((t) => !validTaskLinks(t, plan))) return invalid();
  tasks.forEach((t) => digest(t.id));
  return plan;
}
export function validTaskLinks(t: CodingTask, plan: TaskPlan) {
  return (
    t.points.every((i) => !!plan.points[i - 1]) &&
    t.sections.every((i) => !!plan.sections[i - 1]) &&
    t.sources.every((i) => !!plan.evidence[i - 1]) &&
    t.codes.every((c) => plan.codes.includes(c)) &&
    t.dependsOn.every((id) => plan.tasks.some((other) => other.id === id))
  );
}
export function parsePlanCommand(input: Record<string, unknown>): TaskPlanCommand {
  const common = 'operation workspaceId directory path expectedProjectPath action';
  const base = {
    operation: 'taskPlan' as const,
    workspaceId: textValue(input.workspaceId, 4096),
    directory: textValue(input.directory, 4096),
    path: textValue(input.path, 4096),
    expectedProjectPath: textValue(input.expectedProjectPath, 4096),
  };
  const { action } = input;
  if (action === 'inspect' || action === 'evidence') {
    const history = Object.hasOwn(input, 'history')
      ? { history: count(input.history) || invalid() }
      : {};
    object(
      input,
      common +
        (action === 'inspect' ? '' : ' revision source') +
        ('history' in history ? ' history' : ''),
    );
    return action === 'inspect'
      ? { ...base, action, ...history }
      : {
          ...base,
          action,
          ...history,
          revision: count(input.revision),
          source: count(input.source, 256) || invalid(),
        };
  }
  const version = digest(input.version);
  if (action === 'approve') {
    object(input, common + ' version');
    return { ...base, version, action };
  }
  const revision = count(input.revision);
  const target = { ...base, version, revision };
  const keys = common + ' version revision';
  switch (action) {
    case 'generate': {
      const { revision: _, ...raw } = input;
      const cmd = parseSolutionCommand({ ...raw, operation: 'solution' });
      if (cmd.action !== 'generate') return invalid();
      return { ...cmd, operation: 'taskPlan', revision };
    }
    case 'confirm':
    case 'revise':
      object(input, keys);
      return { ...target, action };
    case 'keep':
    case 'replace':
      object(input, keys + ' id');
      return { ...target, action, id: textValue(input.id) };
    case 'save':
      object(input, keys + ' tasks');
      return { ...target, action, tasks: parseTasks(input.tasks) };
    default:
      return invalid();
  }
}
export interface PlanRules {
  revision: string;
  selected: string[];
}

// A persisted link is a position in one exact Markdown selection, never a second ID list.
// Stale plans can still be inspected without relabelling their links with today's rules.
function fromStored(raw: unknown, rules?: PlanRules) {
  const anchored = !!raw && typeof raw === 'object' && Object.hasOwn(raw, 'anchors');
  const { ruleCount, tasks, batchRefs, suspects, ...rest } = object(
    raw,
    'reference version head branch backend roots tokens ruleCount batchRefs suspects supplemental library rulesRevision base points sections evidence tasks' +
      (anchored ? ' anchors' : ''),
  );
  const length = count(ruleCount, 4096);
  const current = rules && rules.revision === rest.rulesRevision ? rules.selected : undefined;
  if (current && current.length !== length) return invalid();
  const rows = list(tasks, (row) => {
    const { ruleRefs, ...task } = object(
      row,
      'id title goal scope acceptance coordination points sections sources ruleRefs dependsOn',
    );
    if (!Array.isArray(ruleRefs) || ruleRefs.length > length) return invalid();
    const refs = unique(ruleRefs.map((r: unknown) => count(r, length - 1)));
    return { ...task, codes: current ? refs.map((i) => current[i]) : [] };
  });
  if (
    !Array.isArray(batchRefs) ||
    !Array.isArray(suspects) ||
    batchRefs.length > length ||
    suspects.length > length
  )
    return invalid();
  const at = (r: unknown) => current?.[count(r, length - 1)];
  const pending = suspects.map((v: unknown) => {
    const s = object(v, 'index source reason');
    return { code: at(s.index), source: s.source, reason: s.reason };
  });
  return parseTaskPlan({
    ...rest,
    tasks: rows,
    codes: current ?? [],
    batch: current ? batchRefs.map(at) : [],
    suspects: current ? pending : [],
  });
}

export function parsePlanState(raw: unknown, wire = false, rules?: PlanRules) {
  const v = object(
    raw,
    wire
      ? 'kind job candidate approved record revision confirmed history'
      : 'job candidate approved record revision confirmed history',
  );
  if (wire && v.kind !== 'taskPlan') return invalid();
  const read = (s: unknown) =>
    s === null
      ? null
      : wire
        ? fromStored(JSON.parse(textValue(s, SOLUTION_BYTES)), rules)
        : parseTaskPlan(s);
  if (!Array.isArray(v.history) || v.history.length > 100) return invalid();
  const record = read(v.record),
    revision = count(v.revision);
  const job = v.job === null ? null : parseJob(v.job),
    candidate = read(v.candidate);
  if (!!record !== !!revision || (candidate && job?.status !== 'succeeded')) return invalid();
  return {
    job,
    candidate,
    record,
    approved: flag(v.approved),
    revision,
    confirmed: v.confirmed === null ? null : count(v.confirmed, Number.MAX_SAFE_INTEGER),
    history: v.history.map((n: unknown) => count(n) || invalid()),
  };
}
export function parsePlanPage(raw: unknown) {
  const impacted = !!raw && typeof raw === 'object' && Object.hasOwn(raw, 'impact');
  const v = object(
    raw,
    'state baseline requirement design rulesRevision backend available compatible' +
      (impacted ? ' impact' : ''),
  );
  const changed = (v: unknown) => (Array.isArray(v) && !v.length ? [] : indices(v));
  const details = impacted ? object(v.impact, 'points sections all') : undefined;
  if (typeof v.requirement !== 'string' || typeof v.design !== 'string') return invalid();
  return {
    ...(details
      ? {
          impact: {
            points: changed(details.points),
            sections: changed(details.sections),
            all: flag(details.all),
          },
        }
      : {}),
    state: parsePlanState(v.state),
    baseline: parseBaseline(v.baseline),
    requirement: v.requirement,
    design: v.design,
    rulesRevision: digest(v.rulesRevision),
    backend: textValue(v.backend),
    available: flag(v.available),
    compatible: flag(v.compatible),
  };
}
export type PlanPage = ReturnType<typeof parsePlanPage>;
