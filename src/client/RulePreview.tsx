import * as React from 'react';
import type { Rule } from '../shared/ruleCatalog';
import type { Translate } from './locale';
import { DisclosureSummary } from './Controls';
import css from './rules.module.css';

export function RulePreview({ rule, t }: { rule: Rule; t: Translate }) {
  return (
    <details className={css.rulePreview}>
      <DisclosureSummary>{t('rulePreview')}</DisclosureSummary>
      <small>{rule.path}</small>
      <pre>{rule.body}</pre>
    </details>
  );
}
