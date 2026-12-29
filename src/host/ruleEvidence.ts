import { rejectionCategories, type Rejection } from '../shared/ruleBasis';
import type { RulePage } from '../shared/applicableRules';
import { fragmentLength, maxEvidenceIds, type RuleIssue } from '../shared/ruleDiagnostics';

export type Hit = RulePage['evidence'][number];
type Problem = RuleIssue;

export function splitPassages(text: string) {
  const chunk = new RegExp('[\\s\\S]{1,' + fragmentLength + '}', 'gu');
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => line.match(chunk) ?? []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function numberDocument(text: string, source: 'REQ' | 'DES', lines: Map<string, string>) {
  return text
    .split(/\r?\n/)
    .flatMap((line, i) =>
      splitPassages(line).map((value, j) => {
        const key = source + ':L' + (i + 1) + (j ? '#' + (j + 1) : '');
        lines.set(key, value);
        return key + ' ' + value;
      }),
    )
    .join('\n');
}

// Expand unambiguous ranges against the exact document already read. Never infer missing endpoints.
function refs(value: unknown, lines: Map<string, string>): string[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 4096) return;
  const result = new Set<string>();
  for (const id of value) {
    if (typeof id !== 'string' || result.has(id)) return;
    if (lines.has(id)) {
      result.add(id);
    } else {
      const range = /^(REQ|DES):L([1-9]\d{0,7})-L([1-9]\d{0,7})$/u.exec(id);
      if (!range) return;
      const prefix = range[1] + ':L';
      const start = Number(range[2]),
        end = Number(range[3]);
      if (
        start >= end ||
        end - start >= 4096 ||
        !lines.has(prefix + start) ||
        !lines.has(prefix + end)
      )
        return;
      for (let n = start; n <= end; n++) {
        const key = prefix + n;
        if (result.has(key) || lines.has(key + '#2')) return;
        if (lines.has(key)) result.add(key);
      }
    }
    if (result.size > 4096) return;
  }
  return [...result];
}

export function discovery(
  raw: string,
  lines: Map<string, string>,
  labels: Map<string, { ids: string[]; when: string }>,
) {
  const data: unknown = JSON.parse(raw);
  if (
    !isRecord(data) ||
    Object.keys(data).length !== 3 ||
    !Array.isArray(data.facts) ||
    data.facts.length > 4096 ||
    !Array.isArray(data.matches) ||
    data.matches.length > 4096 ||
    !Array.isArray(data.queries) ||
    !data.queries.length ||
    data.queries.length > 4
  )
    throw new Error('RESULT_SHAPE');
  const order = new Map([...lines.keys()].map((key, i) => [key, i]));
  const position = (id: string) => order.get(id) ?? 0;
  const facts = new Set<string>();
  const groups = new Map<string, string[]>();
  for (const rawGroup of data.facts) {
    const group = refs(rawGroup, lines);
    if (!group) throw new Error('EVIDENCE_ID');
    group.sort((a, b) => position(a) - position(b));
    group.forEach((id) => facts.add(id));
    groups.set(group.join(','), group);
  }
  const grouped = [...groups.values()];
  const matches = new Map<string, Set<string>>();
  for (const item of data.matches) {
    if (
      !isRecord(item) ||
      Object.keys(item).length !== 2 ||
      typeof item.scene !== 'string' ||
      !labels.has(item.scene)
    )
      throw new Error('EVIDENCE_ID');
    const entries = refs(item.refs, lines);
    if (!entries) throw new Error('EVIDENCE_ID');
    // Independent changes can cite the same scene. Validate first, then union their source lines.
    const positions = matches.get(item.scene) ?? new Set<string>();
    for (const id of entries) {
      positions.add(id);
      if (!facts.has(id)) grouped.push([id]);
      facts.add(id);
    }
    matches.set(item.scene, positions);
  }
  grouped.sort((a, b) => position(a[0]) - position(b[0]));
  const queries = new Set<string>();
  for (const term of data.queries) {
    if (
      typeof term !== 'string' ||
      !term.trim() ||
      term.length > 96 ||
      !/^[\p{L}\p{N} +#-]+$/u.test(term) ||
      /\d{5}|[\w-]{32}|(?:password|secret|token|api[ -]?key)\s+\S+/i.test(term) ||
      (term.trim().length >= 12 && [...lines.values()].some((line) => line.includes(term.trim())))
    )
      throw new Error('SEARCH_FAILED');
    queries.add(term.trim().replace(/\s+/g, ' '));
  }
  return {
    facts: grouped,
    factCount: groups.size,
    matches,
    queries,
  };
}

export function readMatches(body: unknown, candidates: Set<string>, lines: Map<string, string>) {
  const hits = new Map<string, Hit>(),
    pending = new Map<string, Hit>();
  const issues: Problem[] = [];
  const rejected = new Map<string, Rejection>();
  const result = { hits, pending, rejected, issues };
  if (
    !isRecord(body) ||
    Object.keys(body).length !== 1 ||
    !Array.isArray(body.decisions) ||
    body.decisions.length > 4096
  ) {
    issues.push({ code: 'RESULT_SHAPE' });
    return result;
  }
  const seen = new Set<string>();
  for (const item of body.decisions) {
    if (!isRecord(item) || typeof item.id !== 'string' || !candidates.has(item.id)) {
      issues.push({ code: 'RULE_ID' });
      continue;
    }
    const { id, decision, reason } = item;
    if (seen.has(id)) {
      issues.push({ code: 'DUPLICATE_RULE', rule: id });
      continue;
    }
    seen.add(id);
    if (decision === 'rejected') {
      const category = rejectionCategories.find((c) => c === item.category);
      if (
        Object.keys(item).some(
          (key) => !['id', 'decision', 'category', 'refs', 'reason'].includes(key),
        )
      )
        issues.push({ code: 'RESULT_SHAPE', rule: id });
      else if (
        !category ||
        (reason !== undefined && (typeof reason !== 'string' || reason.length > 240))
      )
        issues.push({ code: 'REASON', rule: id });
      else if (
        'refs' in item &&
        (!Array.isArray(item.refs) || (item.refs.length && !refs(item.refs, lines)))
      )
        issues.push({ code: 'EVIDENCE_ID', rule: id });
      else rejected.set(id, category);
      continue;
    }
    if (!['applicable', 'pending'].some((v) => decision === v) || Object.keys(item).length !== 4) {
      issues.push({ code: 'RESULT_SHAPE', rule: id });
      continue;
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 240) {
      issues.push({ code: 'REASON', rule: id });
      continue;
    }
    const anchors = refs(item.refs, lines);
    if (!anchors) {
      issues.push({ code: 'EVIDENCE_ID', rule: id });
      continue;
    }
    const evidence = new Set(anchors);
    const quote = [...lines.keys()]
      .filter((key) => evidence.has(key))
      .slice(0, maxEvidenceIds)
      .map((key) => lines.get(key))
      .join('\n…\n');
    (decision === 'applicable' ? hits : pending).set(id, { id, quote, reason: reason.trim() });
  }
  for (const id of candidates) if (!seen.has(id)) issues.push({ code: 'UNDECIDED', rule: id });
  if (issues.length) {
    hits.clear();
    pending.clear();
    rejected.clear();
  }
  return result;
}
