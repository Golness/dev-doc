import * as React from 'react';
import type { RuleRow } from '../shared/ruleBasis';
import type { Translate } from './locale';
import css from './rules.module.css';

export function SourceTags({ t, row }: { t: Translate; row?: RuleRow }) {
  if (!row) return null;
  return (
    <div className={css.sourceTags}>
      {row.sources.map((source) => (
        <span key={source}>{t('ruleSource' + source)}</span>
      ))}
    </div>
  );
}
