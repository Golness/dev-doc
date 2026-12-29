import { createHash } from 'node:crypto';
import { AppError } from '../shared/errors';
import { transportErrors } from '../shared/errors/transport';
import type { Identity, Lookup } from '../shared/ruleProject';
import type { Selection } from '../shared/applicableRules';
import type { StandardsSnapshot } from '../shared/openviking';
import { isCode, ruleDirectory } from '../shared/ruleCatalog';
import type { RuleBasis, RuleSource, RuleRow, Rejection } from '../shared/ruleBasis';

export function ruleFingerprint(document: string, project: Extract<Lookup, { status: 'ready' }>) {
  return createHash('sha256')
    .update(JSON.stringify([document, project.id, project.scopes, project.version]))
    .digest('hex');
}

type Scope = Pick<Selection, 'requirement' | 'design' | 'entries' | 'required'>;
export type RulePlan = ReturnType<typeof planRules>;

export function explicit(text: string) {
  return new Set((text.match(/[A-Za-z0-9_-]+/g) ?? []).filter(isCode));
}

/** The registry grants paths. A document reference can select a rule but cannot expand scope. */
export function planRules(input: Scope, index: StandardsSnapshot) {
  const paths = new Set<string>();
  const ids = new Map<string, Set<RuleSource>>();
  const outside = new Set<string>();
  const missing = new Set<string>();
  const adopt = (path: string) => input.entries.some((scope) => path.startsWith(scope + '/'));
  function mark(id: string, source: RuleSource) {
    const row = ids.get(id) ?? new Set<RuleSource>();
    row.add(source);
    ids.set(id, row);
  }

  const registered = ruleDirectory(index.files);
  const references = (text: string, source: 'requirement' | 'design') => {
    for (const id of explicit(text)) {
      // A source range such as L67-68 is not an unknown rule. Real registry entries win.
      if (!registered.has(id) && /^L\d+-\d+$/.test(id)) continue;
      mark(id, source);
    }
  };
  references(input.requirement, 'requirement');
  references(input.design, 'design');
  for (const id of input.required) mark(id, 'required');
  for (const [id, { path }] of registered) {
    if (!adopt(path)) {
      if (ids.has(id)) outside.add(id);
      continue;
    }
    if (ids.has(id)) paths.add(path);
  }
  for (const id of ids.keys()) if (!registered.has(id)) missing.add(id);
  return { paths, ids, outside, missing, registered, mark, conditions: new Map<string, string>() };
}

export function scopeInfo(
  input: { identity: Identity; revision: string },
  lookup?: Lookup,
): RuleBasis {
  const { revision, identity } = input;
  const project =
    lookup?.status === 'ready' ? lookup.id : identity.source === 'declared' ? identity.id : null;
  const origin =
    identity.source === 'declared'
      ? 'declared'
      : project && identity.source === 'names'
        ? identity.git === project
          ? 'git'
          : 'directory'
        : null;
  const problem =
    identity.source === 'invalid'
      ? 'malformed'
      : identity.source === 'duplicate' || identity.source === 'unreadable'
        ? identity.source
        : lookup?.status === 'unregistered' && identity.source === 'names'
          ? 'unknown'
          : lookup && lookup.status !== 'ready'
            ? lookup.status
            : null;
  const entries = lookup?.status === 'ready' ? lookup.scopes : [];
  return { revision, project, origin, problem, entries, run: false, rows: [] };
}

export function explain(
  basis: RuleBasis,
  input: Selection,
  snapshot: StandardsSnapshot,
  plan: RulePlan,
  ranked: { rule: { id: string }; sources: RuleSource[] }[],
  result: {
    hits: { id: string; reason: string }[];
    proposals: { id: string }[];
    rejected: Map<string, Rejection>;
    unresolved: Set<string>;
  },
): RuleBasis {
  const excluded = new Set(input.excluded);
  const confirmed = new Set(result.hits.map((hit) => hit.id));
  const pending = new Set(result.proposals.map((hit) => hit.id));
  const { conditions } = plan;
  const rows: RuleRow[] = ranked.map(({ rule: { id }, sources }) => {
    const category = result.rejected.get(id);
    const decision = (): RuleRow['decision'] => {
      if (confirmed.has(id)) return 'confirmed';
      if (pending.has(id)) return 'pending';
      if (category) return 'negative';
      if (result.unresolved.has(id)) return 'unchecked';
      if (excluded.has(id)) return 'excluded';
      if (sources.includes('required')) return 'required';
      return input.eligible.includes(id) ? 'unread' : 'otherStage';
    };
    return {
      id,
      sources,
      decision: decision(),
      ...(category && { category }),
      ...(excluded.has(id) &&
        !sources.includes('required') &&
        input.eligible.includes(id) && { manuallyExcluded: true }),
      ...(conditions.has(id) ? { when: conditions.get(id) } : {}),
    };
  });
  const invalid = new Set(snapshot.catalog?.invalid);
  for (const [id, labels] of plan.ids) {
    const outside = plan.outside.has(id);
    if (outside || invalid.has(id) || plan.missing.has(id)) {
      rows.push({
        id,
        sources: [...labels],
        decision: outside ? 'outside' : invalid.has(id) ? 'invalid' : 'unverified',
      });
    }
  }
  if (rows.length > 8192) throw new AppError(transportErrors.responseTooLarge, 413);
  return { ...basis, run: true, rows };
}
