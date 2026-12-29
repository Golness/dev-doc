import { count, flag, invalid, object, textValue } from './agentValues';
import { status } from './agentJobs';
import { WORKTREE, digest, parseBaseline, solutionList, type SolutionTarget } from './solution';
import { parseRun } from './coding';
import { ruleCoverage } from './ruleEvidence';
import { thread } from './codeReview';

/** The last independently authorized stage. Later stages never imply permission to publish. */
export const automaticStages = ['draft', 'adopt', 'confirm', 'code', 'review', 'repair'] as const;
export type AutomaticStage = (typeof automaticStages)[number];
export type DeliveryChange =
  | { action: 'take' | 'pause' | 'resume' | 'step' }
  | { action: 'auto'; approved: true; backend: string; roots: string[]; through?: AutomaticStage }
  | { action: 'draft'; plan: number; selected: string[] }
  | { action: 'prepareRelease'; run: string; version: number }
  | { action: 'publish'; commit: string; approved: true; checks: true }
  | { action: 'drop'; id: number };
export type DeliveryCommand = SolutionTarget & { operation: 'delivery' } & (
    | { action: 'inspect' }
    | { action: 'history'; run: string; version: number }
    | (DeliveryChange & { revision: number; stamp: string })
  );
export function parseDeliveryCommand(v: Record<string, unknown>): DeliveryCommand {
  const target = {
    operation: 'delivery' as const,
    workspaceId: textValue(v.workspaceId, 4096),
    directory: textValue(v.directory, 4096),
    path: textValue(v.path, 4096),
    expectedProjectPath: textValue(v.expectedProjectPath, 4096),
  };
  const common = 'operation workspaceId directory path expectedProjectPath action';
  const action = v.action;
  if (action === 'inspect') {
    object(v, common);
    return { ...target, action };
  }
  if (action === 'history') {
    object(v, common + ' run version');
    return { ...target, action, run: textValue(v.run), version: count(v.version) || invalid() };
  }
  const keys = common + ' revision stamp';
  const base = { ...target, revision: count(v.revision), stamp: digest(v.stamp) };
  switch (action) {
    case 'auto': {
      const extended = Object.hasOwn(v, 'through');
      object(v, keys + ' approved backend roots' + (extended ? ' through' : ''));
      const through = extended ? choice(v.through, automaticStages) : undefined;
      const roots = solutionList(v.roots, 32);
      if (
        (roots.includes(WORKTREE) && roots.length !== 1) ||
        !roots.length ||
        roots.length !== new Set(roots).size ||
        v.approved !== true
      )
        return invalid();
      return {
        ...base,
        action,
        backend: textValue(v.backend),
        approved: true,
        roots,
        ...(through ? { through } : {}),
      };
    }
    case 'draft':
      object(v, keys + ' plan selected');
      return {
        ...base,
        action,
        plan: count(v.plan),
        selected: solutionList(v.selected, 128).map(digest),
      };
    case 'prepareRelease':
      object(v, keys + ' run version');
      return { ...base, action, run: textValue(v.run), version: count(v.version) || invalid() };
    case 'publish':
      object(v, keys + ' commit approved checks');
      if (v.approved !== true || v.checks !== true) return invalid();
      return { ...base, action, commit: oid(v.commit), approved: true, checks: true };
    case 'drop':
      object(v, keys + ' id');
      return { ...base, action, id: count(v.id) };
    case 'take':
    case 'pause':
    case 'resume':
    case 'step':
      object(v, keys);
      return { ...base, action };
    default:
      return invalid();
  }
}
const actions = [
  'delivered',
  'requirement',
  'rules',
  'solution',
  'solutionDecision',
  'incompatible',
  'approve',
  'plan',
  'planDecision',
  'stale',
  'confirm',
  'select',
  'coding',
  'running',
  'paused',
] as const;
function list<T>(raw: unknown, max: number, parse: (x: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > max) return invalid();
  return raw.map(parse);
}
function choice<T extends string>(raw: unknown, choices: readonly T[]) {
  return choices.find((x) => x === raw) ?? invalid();
}
function oid(value: unknown) {
  const s = textValue(value, 64);
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s) ? s : invalid();
}
function parseRelease(raw: unknown) {
  const r = object(raw, 'run version branch base commit paths prepared published digest');
  const paths = solutionList(r.paths, 32);
  if (!paths.length || new Set(paths).size !== paths.length) return invalid();
  return {
    run: textValue(r.run),
    version: count(r.version) || invalid(),
    branch: textValue(r.branch, 4096),
    base: oid(r.base),
    commit: oid(r.commit),
    paths,
    prepared: count(r.prepared, Number.MAX_SAFE_INTEGER),
    published: r.published === null ? null : count(r.published, Number.MAX_SAFE_INTEGER),
    digest: digest(r.digest),
  };
}
export function parseDeliveryState(raw: unknown) {
  const extra = typeof raw === 'object' && raw !== null && 'destination' in raw;
  const v = object(
    raw,
    'release events writer ready revision paused automatic drafts impact next stage reason plan approved current confirmed runs' +
      (extra ? ' destination' : ''),
  );
  const target = extra ? object(v.destination, 'branch moved') : null;
  const destination = target
    ? { branch: textValue(target.branch, 4096), moved: flag(target.moved) }
    : null;
  if (destination && !destination.branch.startsWith('hotfix/')) return invalid();
  return {
    ...(destination ? { destination } : {}),
    release: v.release === null ? null : parseRelease(v.release),
    events: list(v.events, 100, (raw) => {
      const row = object(raw, 'action at plan version');
      return {
        action: choice(row.action, [
          'pause',
          'resume',
          'auto',
          'allowAdopt',
          'allowConfirm',
          'allowCode',
          'allowReview',
          'allowRepair',
          'step',
          'draft',
          'drop',
          'take',
          'prepareRelease',
          'publish',
        ] as const),
        at: count(row.at, Number.MAX_SAFE_INTEGER),
        plan: count(row.plan),
        version: digest(row.version),
      };
    }),
    writer: v.writer === null ? null : textValue(v.writer),
    ready: flag(v.ready),
    revision: count(v.revision),
    paused: flag(v.paused),
    automatic: flag(v.automatic),
    next: choice(v.next, actions),
    stage: choice(v.stage, [
      'requirement',
      'rules',
      'solution',
      'taskPlan',
      'coding',
      'delivery',
    ] as const),
    reason: textValue(v.reason),
    plan: count(v.plan),
    approved: flag(v.approved),
    current: flag(v.current),
    confirmed: flag(v.confirmed),
    impact: list(v.impact, 5, (x) =>
      choice(x, ['demand', 'design', 'rules', 'source', 'policy'] as const),
    ),
    drafts: list(v.drafts, 16, (raw) => {
      const d = object(raw, 'id revision version selected order');
      return {
        id: count(d.id),
        revision: count(d.revision),
        version: digest(d.version),
        selected: solutionList(d.selected, 128).map(digest),
        order: solutionList(d.order, 128).map(digest),
      };
    }),
    runs: list(v.runs, 100, (raw) => {
      const r = object(raw, 'id status revision done total updated version review');
      return {
        id: textValue(r.id),
        status: status(r.status),
        review: r.review === null ? null : reviewSummary(r.review),
        revision: count(r.revision),
        done: count(r.done, 128),
        total: count(r.total, 128),
        updated: count(r.updated, Number.MAX_SAFE_INTEGER),
        version: count(r.version, 4096),
      };
    }),
  };
}
export function parseDelivery(raw: unknown) {
  const v = object(
    raw,
    'state baseline stamp backend ready pending hasDemand hasDesign compatible granted failed',
  );
  return {
    state: parseDeliveryState(v.state),
    baseline: parseBaseline(v.baseline),
    pending: flag(v.pending),
    stamp: digest(v.stamp),
    backend: textValue(v.backend),
    ready: flag(v.ready),
    hasDemand: flag(v.hasDemand),
    hasDesign: flag(v.hasDesign),
    compatible: flag(v.compatible),
    granted: flag(v.granted),
    failed: v.failed === null ? null : textValue(v.failed),
  };
}
export type DeliveryPage = ReturnType<typeof parseDelivery>;
export function parseBatchHistory(raw: unknown) {
  const v = object(raw, 'run threads');
  return { run: parseRun(v.run), threads: list(v.threads, 4096, thread) };
}

function reviewSummary(raw: unknown) {
  const v = object(raw, 'ready partial rounds coverage rulesRevision');
  const c = v.coverage === null ? null : ruleCoverage(v.coverage);
  return {
    ready: flag(v.ready),
    partial: flag(v.partial),
    rounds: count(v.rounds, 5),
    rulesRevision: digest(v.rulesRevision),
    coverage: c,
  };
}
