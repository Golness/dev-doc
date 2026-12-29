import { AppError } from './errors';
import { transportErrors } from './errors/transport';
import { parseProjectBasis } from './ruleProject';
import { isCode } from './ruleCatalog';
import { fields, record } from './commandFields';

export const sources = ['required', 'scene', 'requirement', 'design', 'semantic', 'read'] as const;
export type RuleSource = (typeof sources)[number];
const decisions = [
  'required',
  'confirmed',
  'pending',
  'negative',
  'otherStage',
  'excluded',
  'invalid',
  'outside',
  'unchecked',
  'unverified',
  'unread',
] as const;
export type Decision = (typeof decisions)[number];
export const rejectionCategories = ['unmet', 'exception', 'background', 'stage', 'absent'] as const;
export type Rejection = (typeof rejectionCategories)[number];
export interface RuleRow {
  category?: Rejection;
  manuallyExcluded?: true;
  id: string;
  sources: RuleSource[];
  decision: Decision;
  when?: string;
}
const activities = [
  'discovery',
  'evidence',
  'search',
  'load',
  'judgment',
  'read',
  'submitted',
] as const;
export type RuleActivity = (typeof activities)[number];
const measures = [
  'discoveryMs',
  'judgmentMs',
  'facts',
  'scenes',
  'calls',
  'duplicates',
  'documents',
  'searches',
  'topics',
  'read',
  'searchMs',
  'agentMs',
  'totalMs',
] as const;
type RunStats = Record<(typeof measures)[number], number> & {
  tokens: number | null;
  activity: RuleActivity;
};
export interface RuleBasis extends ReturnType<typeof parseProjectBasis> {
  revision: string;
  run: boolean;
  rows: RuleRow[];
  stats?: RunStats;
}
function bad(): never {
  throw new AppError(transportErrors.invalidResponse, 502);
}
export function parseRevision(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) bad();
  return value;
}
function count(n: unknown) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > 2147483647) bad();
  return n;
}
function parseStats(raw: unknown): RunStats {
  const v = record(raw);
  fields(v, [...measures, 'tokens', 'activity']);
  const activity = activities.find((value) => value === v.activity);
  if (!activity) bad();
  return {
    discoveryMs: count(v.discoveryMs),
    judgmentMs: count(v.judgmentMs),
    activity,
    facts: count(v.facts),
    scenes: count(v.scenes),
    calls: count(v.calls),
    duplicates: count(v.duplicates),
    tokens: v.tokens === null ? null : count(v.tokens),
    documents: count(v.documents),
    searches: count(v.searches),
    topics: count(v.topics),
    read: count(v.read),
    searchMs: count(v.searchMs),
    agentMs: count(v.agentMs),
    totalMs: count(v.totalMs),
  };
}
export function parseBasis(value: unknown): RuleBasis {
  const v = record(value);
  fields(v, ['revision', 'entries', 'project', 'origin', 'problem', 'run', 'rows', 'stats']);
  if (typeof v.run !== 'boolean' || !Array.isArray(v.rows) || v.rows.length > 8192) bad();
  const seen = new Set<string>();
  const rows = v.rows.map((raw: unknown): RuleRow => {
    const row = record(raw);
    fields(row, ['id', 'sources', 'decision', 'when', 'category', 'manuallyExcluded']);
    const { id, sources: labels } = row;
    const decision = decisions.find((d) => d === row.decision);
    if (
      !decision ||
      !isCode(id) ||
      seen.has(id) ||
      !Array.isArray(labels) ||
      !labels.length ||
      labels.length > sources.length ||
      new Set(labels).size !== labels.length ||
      !labels.every((s): s is RuleSource => sources.some((item) => s === item))
    )
      bad();
    seen.add(id);
    const category = rejectionCategories.find((c) => c === row.category);
    if (decision === 'negative' ? !category : row.category !== undefined) bad();
    if (row.manuallyExcluded !== undefined && row.manuallyExcluded !== true) bad();
    const { when } = row;
    if (
      labels.includes('scene') !== (when !== undefined) ||
      (when !== undefined && (typeof when !== 'string' || !when.trim() || when.length > 4096))
    )
      bad();
    return {
      id,
      sources: labels,
      decision,
      ...(category && { category }),
      ...(row.manuallyExcluded && { manuallyExcluded: true }),
      ...(when ? { when } : {}),
    };
  });
  if (v.stats !== undefined && !v.run) bad();
  return {
    ...parseProjectBasis(v),
    revision: parseRevision(v.revision),
    run: v.run,
    rows,
    ...(v.stats === undefined ? {} : { stats: parseStats(v.stats) }),
  };
}
