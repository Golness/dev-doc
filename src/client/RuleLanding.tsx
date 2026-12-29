import { ruleAnalysisFailed, ruleSummary } from './ruleDiagnostics';
import * as React from 'react';
import type { RulePage } from '../shared/applicableRules';
import { Button } from './Controls';
import { Icon } from './Icon';
import type { Translate, dictionaries } from './locale';
import { StateGuide } from './StateGuide';

interface Props {
  title: string;
  page?: RulePage;
  loading: boolean;
  browsing?: boolean;
  busy: boolean;
  error: string;
  t: Translate;
  onDocument: () => void;
  onSettings: () => void;
  onParse: () => void;
  onAdd?: () => void;
  review?: React.ReactNode;
  onIgnore?: () => void;
}

function headingFor({
  loading,
  browsing,
  error,
  page,
}: Props): keyof typeof dictionaries.zh & keyof typeof dictionaries.en {
  if (loading) return browsing ? 'ruleBrowsing' : 'ruleFinding';
  if (error) return 'ruleLoadFailed';
  if (!page) return 'ruleProgressStopped';
  switch (page.warning) {
    case 'fallback':
      return ruleAnalysisFailed(page) ? 'ruleProgressFailed' : 'rulesStatusfallback';
    case 'limited':
      return 'rulesStatuslimited';
    case 'unavailable':
      return 'ruleOffline';
    case 'noScope':
      return 'rulesStatusnoScope';
    case 'noDocument':
      return 'ruleMissingInput';
    case 'incomplete':
      return 'ruleIncomplete';
    case 'expired':
      return 'rulesStatusexpired';
    default:
      return 'ruleNone';
  }
}

export function RuleLanding(props: Props) {
  const { title, page, loading, error, t, onDocument, onSettings, onParse, onAdd } = props;
  const warning = page?.warning;
  const offline = warning === 'unavailable';
  const missing = warning === 'noDocument';
  const failed = !loading && (!!error || (page && ruleAnalysisFailed(page)));
  const firstRun = page?.verification === 'missing' && !warning && !error;
  const message = loading
    ? props.browsing
      ? ''
      : t('ruleBackground')
    : error ||
      (warning
        ? ruleSummary(t, page)
        : page?.diagnostics && 'issues' in page.diagnostics && page.diagnostics.missingSkill
          ? t('ruleNoneHelp') +
            '\n' +
            t('promptSkillMissing', { name: page.diagnostics.missingSkill })
          : t(page ? 'ruleNoneHelp' : 'ruleStoppedHelp'));
  return (
    <StateGuide
      kind={loading ? 'loading' : failed ? 'error' : 'search'}
      title={t(headingFor(props))}
      message={message}
      subject={
        <>
          <Icon kind="requirement" size={16} />
          <span data-devdoc-tip={title}>{title}</span>
        </>
      }
    >
      {(loading || missing) && (
        <Button
          variant={loading ? 'ghost' : 'primary'}
          tone={loading ? 'business' : 'neutral'}
          onClick={onDocument}
        >
          <Icon kind="back" size={16} />
          {t('ruleReturn')}
        </Button>
      )}
      {!loading && props.review}
      {!loading && !missing && (
        <Button
          variant={firstRun ? 'primary' : 'outline'}
          tone={failed ? 'business' : 'neutral'}
          disabled={props.busy}
          onClick={onParse}
        >
          <Icon kind="refresh" size={16} />
          {t(firstRun ? 'ruleStart' : 'rulesParse')}
        </Button>
      )}
      {!loading && offline && (
        <Button variant="primary" onClick={onSettings}>
          {t('openOvSettings')}
        </Button>
      )}
      {onAdd && !missing && (
        <Button
          disabled={props.busy}
          variant={loading || failed || page?.verification === 'missing' ? 'outline' : 'primary'}
          onClick={onAdd}
        >
          <Icon kind="plus" size={16} />
          {t('rulesAdd')}
        </Button>
      )}
      {!loading && !error && props.onIgnore && (
        <Button
          variant="ghost"
          disabled={props.busy}
          tooltip={t('rulesIgnoreHelp')}
          onClick={props.onIgnore}
        >
          {t('rulesIgnore')}
        </Button>
      )}
    </StateGuide>
  );
}
