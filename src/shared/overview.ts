import { count, invalid, object, textValue } from './agentValues';

function stage(value: unknown) {
  switch (value) {
    case 'requirement':
    case 'rules':
    case 'solution':
    case 'taskPlan':
    case 'delivery':
    case 'coding':
      return value;
    default:
      return invalid();
  }
}

function reason(value: unknown) {
  switch (value) {
    case 'running':
    case 'failed':
    case 'paused':
    case 'interrupted':
    case 'candidate':
    case 'expired':
    case 'saved':
    case 'view':
    case 'pending':
    case 'staleRules':
    case 'stalePlan':
    case 'matched':
    case 'manual':
    case 'confirm':
    case 'select':
    case 'blocker':
    case 'delivered':
    case 'review':
      return value;
    default:
      return invalid();
  }
}

export function parseSummary(value: unknown, after: number) {
  const v = object(value, 'kind rows next');
  const next = count(v.next);
  if (
    v.kind !== 'overview' ||
    !Array.isArray(v.rows) ||
    v.rows.length > 20 ||
    (next && next <= after)
  )
    return invalid();
  const rows = v.rows.map((item: unknown) => {
    const row = object(item, 'directory job path stage reason done total version updated');
    const total = count(row.total);
    const path = textValue(row.path, 1024);
    if (!/^(?:[^/\\:]+-)?需求文档\.md$/u.test(path)) return invalid();
    const job = row.job === null ? null : textValue(row.job);
    if (job && row.stage !== 'solution' && row.stage !== 'taskPlan') return invalid();
    return {
      job,
      directory: textValue(row.directory, 4096),
      path,
      stage: stage(row.stage),
      reason: reason(row.reason),
      done: count(row.done, total),
      total,
      version: count(row.version),
      updated: count(row.updated, Number.MAX_SAFE_INTEGER),
    };
  });
  return { kind: v.kind, rows, next };
}

export type Summary = ReturnType<typeof parseSummary>['rows'][number];

export function parseOverview(value: unknown, after: number) {
  const v = object(value, 'project summary');
  return { project: textValue(v.project, 4096), summary: parseSummary(v.summary, after) };
}
