import * as React from 'react';
import { SourceTags } from './RuleSourceTags';
import { MarkdownEditor } from './MarkdownEditor';
import { Button } from './Controls';
import { StateGuide } from './StateGuide';
import type { Rule } from '../shared/ruleCatalog';
import type { RulePage } from '../shared/applicableRules';
import type { Translate } from './locale';
import { resolveLink, type StandardsLocation } from './standardsLinks';
import css from './rules.module.css';

export function RuleDetail({
  current,
  filtered,
  rule,
  status,
  manual,
  badge,
  hit,
  basis,
  displayUnavailable,
  snapshot,
  busy,
  t,
  dark,
  clear,
  back,
  remove,
  setLibrary,
  setError,
}: {
  current: string;
  filtered: boolean;
  rule?: Rule;
  status: (id: string) => string;
  manual: boolean;
  badge: (id: string) => React.ReactNode;
  hit?: RulePage['evidence'][number];
  basis?: RulePage['basis'];
  displayUnavailable?: boolean;
  snapshot?: RulePage['snapshot'];
  busy: boolean;
  t: Translate;
  dark: boolean;
  clear: () => void;
  back: () => void;
  remove: () => void;
  setLibrary: (value: StandardsLocation) => void;
  setError: (value: string) => void;
}) {
  const source = basis?.rows.find((row) => row.id === current);
  return (
    <section className={css.detail} key={current}>
      {!current && (
        <StateGuide kind="search" title={t('rulesNoMatch')}>
          <Button onClick={clear}>{t('clearFilters')}</Button>
        </StateGuide>
      )}
      {current && (
        <Button className={css.back} size="sm" onClick={back}>
          {t('rulesList')}
        </Button>
      )}
      {current && (
        <>
          <div className={css.line}>
            <span>
              <code className={css.ruleId}>{current}</code>
              {badge(current)}
              {filtered && <small> {t('ruleFiltered')}</small>}
            </span>
            {status(current) === 'active' && (
              <Button variant="ghost" tone="danger" size="sm" disabled={busy} onClick={remove}>
                {t('rulesDelete')}
              </Button>
            )}
          </div>
          {rule && <h2>{rule.title}</h2>}
          <SourceTags t={t} row={source} />
          {source?.when && (
            <p>
              {t('basisWhen')} · {source.when}
            </p>
          )}
          {rule &&
            status(current) === 'active' &&
            !!basis?.entries.length &&
            !basis.entries.includes(rule.group) && <p>{t('basisOutside')}</p>}
          {status(current) !== 'active' ? (
            <p>
              {t(
                status(current) === 'pending'
                  ? 'rulesUnknown'
                  : rule
                    ? 'rulesRetired'
                    : 'rulesMissing',
              )}
            </p>
          ) : manual ? (
            <small>{t('rulesManual')}</small>
          ) : source?.decision === 'required' ? (
            <small>{t('ruleDecisionrequired')}</small>
          ) : !hit ? (
            <small>
              {t(
                displayUnavailable
                  ? 'rulesBasisUnavailable'
                  : basis?.run
                    ? 'rulesUnclear'
                    : 'rulesBasisMissing',
              )}
            </small>
          ) : null}
          {hit && status(current) === 'active' && (
            <section className={css.evidence}>
              <h3>{t(hit.reason ? 'rulesReason' : 'rulesRelated')}</h3>
              {hit.reason && <p>{hit.reason}</p>}
              <blockquote>{hit.quote}</blockquote>
            </section>
          )}
          {rule && status(current) !== 'pending' && (
            <>
              <div className={css.line}>
                <h3>{t('rulesSource')}</h3>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setLibrary({ path: rule.path, anchor: current })}
                >
                  {t('rulesFull')}
                </Button>
              </div>
              <small>{rule.path}</small>
              <div className={css.body}>
                <MarkdownEditor
                  key={snapshot?.revision + current}
                  editable={false}
                  text={rule.body}
                  t={t}
                  dark={dark}
                  onLink={(href) => {
                    const next = resolveLink(rule.path, href);
                    if (next) setLibrary(next);
                    else setError(t('standardsLink'));
                  }}
                />
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
