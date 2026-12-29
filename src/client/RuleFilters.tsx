import * as React from 'react';
import type { RulePage } from '../shared/applicableRules';
import type { Rule } from '../shared/ruleCatalog';
import { Button, Checkbox } from './Controls';
import { Segments } from './Segments';
import { TreeFilters } from './TreeFilters';
import type { Translate } from './locale';
import css from './rules.module.css';

type Filter = { mode: 'hide' | 'only'; groups: string[] } | { mode: 'all' };
const labels: Record<string, string> = {
  'projects/devdoc': 'DevDoc',
  typescript: 'TypeScript',
  rust: 'Rust',
  java: 'Java',
};

export function groupLabel(group: string, t: Translate) {
  const acronym = /^stacks\/([a-z]{3})$/.exec(group)?.[1];
  return acronym?.toUpperCase() ?? labels[group] ?? (group || t('rulesOther'));
}

function describe(group: string, t: Translate) {
  if (group.startsWith('projects/'))
    return { kind: t('requiredProject'), name: group.slice('projects/'.length) };
  if (group.startsWith('stacks/'))
    return { kind: t('requiredStack'), name: groupLabel(group, t).replace(/^stacks\//, '') };
  return { kind: t('requiredLanguage'), name: groupLabel(group, t) };
}

export function useRuleFilters(
  key: string,
  page: RulePage | undefined,
  index: ReadonlyMap<string, Rule>,
) {
  const [choice, setChoice] = React.useState<{ key: string; filter: Filter }>();
  const sources = React.useMemo(() => {
    const groups = new Map<string, number>();
    const byId = new Map<string, string>();
    const active = new Set(page?.snapshot?.catalog?.active);
    const linked = new Set(page?.selected);
    const required =
      page?.required ??
      page?.basis?.rows.filter((row) => row.decision === 'required').map((row) => row.id) ??
      [];
    for (const id of required) {
      const group = index.get(id)?.group;
      // Keep unresolved and invalid links visible for inspection and cleanup.
      if (!group || !active.has(id) || !linked.has(id)) continue;
      groups.set(group, (groups.get(group) ?? 0) + 1);
      byId.set(id, group);
    }
    const rank = (group: string) =>
      group.startsWith('projects/') ? 0 : group.startsWith('stacks/') ? 1 : 2;
    const names = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    return { groups, byId, names };
  }, [page, index]);
  const scope = JSON.stringify([key, page?.basis?.project, sources.names]);
  const filter: Filter =
    choice?.key === scope ? choice.filter : { mode: 'hide', groups: sources.names };
  const chosen = new Set(filter.mode === 'all' ? [] : filter.groups);
  const mode = chosen.size ? filter.mode : 'all';
  const includes = (id: string) => {
    const group = sources.byId.get(id);
    return mode === 'all' || (mode === 'only') === (group !== undefined && chosen.has(group));
  };
  return {
    ...sources,
    mode,
    chosen,
    includes,
    set: (filter: Filter) => setChoice({ key: scope, filter }),
  };
}

export function RuleFilters({
  t,
  filters,
  query,
  setQuery,
  clear,
  onChange,
  tools,
}: {
  t: Translate;
  filters: ReturnType<typeof useRuleFilters>;
  query: string;
  setQuery: (query: string) => void;
  clear: () => void;
  onChange: (filter: Filter) => void;
  tools: React.ReactNode;
}) {
  const { names, groups, chosen, mode } = filters;
  const active = names.filter((group) => chosen.has(group));
  const count = active.reduce((sum, group) => sum + (groups.get(group) ?? 0), 0);
  const changeMode = (value: Filter['mode']) => {
    if (value === 'all') onChange({ mode: 'all' });
    else onChange({ mode: value, groups: active.length ? active : names });
  };
  const toggle = (group: string) => {
    const next = chosen.has(group) ? active.filter((item) => item !== group) : [...active, group];
    if (mode === 'all' || !next.length) onChange({ mode: 'all' });
    else onChange({ mode, groups: next });
  };
  const chips = active.map((group) => ({
    key: group,
    label: t(mode === 'only' ? 'onlyRequiredChip' : 'hideRequiredChip', {
      name: describe(group, t).name,
    }),
    remove: () => toggle(group),
  }));
  return (
    <TreeFilters
      title={t('rulesTab')}
      searchLabel={t('rulesSearch')}
      t={t}
      query={query}
      setQuery={setQuery}
      clear={clear}
      tools={tools}
      chips={chips}
    >
      {names.length ? (
        <>
          <div className={css.filterMode}>
            <span>{t('requiredRules')}</span>
            <Segments
              label={t('requiredRules')}
              value={mode}
              options={[
                { value: 'hide', label: t('requiredHide') },
                { value: 'only', label: t('requiredOnly') },
                { value: 'all', label: t('all') },
              ]}
              onChange={changeMode}
            />
          </div>
          {mode !== 'all' &&
            names.map((group) => {
              const { name, kind } = describe(group, t);
              return (
                <label key={group} className={css.filterSource}>
                  <Checkbox checked={chosen.has(group)} onChange={() => toggle(group)} />
                  <span>{kind}</span>
                  <strong>{name}</strong>
                  <span>{groups.get(group)}</span>
                </label>
              );
            })}
          <div className={css.filterFooter}>
            <span>
              {mode === 'all'
                ? t('all')
                : t(mode === 'hide' ? 'requiredHidden' : 'requiredShown', { count })}
            </span>
            <Button
              variant="ghost"
              size="sm"
              tone="business"
              onClick={() => onChange({ mode: 'hide', groups: names })}
            >
              {t('requiredReset')}
            </Button>
          </div>
        </>
      ) : (
        <span>{t('requiredEmpty')}</span>
      )}
    </TreeFilters>
  );
}
