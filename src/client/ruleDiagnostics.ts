import type { RulePage } from '../shared/applicableRules';
import type { Translate } from './locale';

type RuleResult = Pick<RulePage, 'warning' | 'diagnostics' | 'basis' | 'review' | 'difference'>;

// A completed request can carry a failed analysis and an empty review envelope.
export function ruleAnalysisFailed({ warning, review, difference }: RuleResult) {
  return (
    warning === 'unavailable' ||
    warning === 'incomplete' ||
    warning === 'expired' ||
    (warning === 'fallback' && !review?.model.length && !difference)
  );
}

export function ruleSummary(t: Translate, result: RuleResult) {
  const { warning, diagnostics, basis } = result;
  const failed = warning === 'fallback' && ruleAnalysisFailed(result);
  const lines = warning ? [t(failed ? 'rulesAnalysisUnchanged' : 'rulesWarning' + warning)] : [];
  if (!diagnostics) return lines.join('\n');
  if ('libraryError' in diagnostics) {
    const code = diagnostics.libraryError;
    const reason = t(
      ['OV_TIMEOUT', 'OV_SOURCE_UNAVAILABLE', 'OV_TARGET_CHANGED', 'OV_BUSY'].includes(code)
        ? 'ruleIssue' + code
        : code,
    );
    return reason + ' (' + code + ')';
  }
  const { confirmed, issues, missingSkill } = diagnostics;
  const reasons = issues.map(({ code, rule, line, column, httpStatus }) => {
    const reason = t(
      [
        'SEARCH_FAILED',
        'NOT_READ',
        'UNDECIDED',
        'INPUT_LIMIT',
        'JSON_INVALID',
        'RESULT_SHAPE',
        'RULE_ID',
        'DUPLICATE_RULE',
        'EVIDENCE_ID',
        'REASON',
        'FAILED',
      ].includes(code)
        ? 'ruleIssue' + code
        : code,
    );
    const position = line ? t(column ? 'rulePosition' : 'ruleLine', { line, column }) : undefined;
    return [
      rule,
      position,
      reason + ' (' + code + ')',
      httpStatus ? 'HTTP ' + httpStatus : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
  });
  if (failed && basis?.stats)
    lines.unshift(t('basisActivity', { step: t('basisStep_' + basis.stats.activity) }));
  if (failed) lines.unshift(...reasons);
  const counts = [t('ruleStats', { confirmed })];
  if (diagnostics.unchecked) counts.push(t('ruleUnchecked', { count: diagnostics.unchecked }));
  lines.push(counts.join(' · '));
  if (missingSkill) lines.push(t('promptSkillMissing', { name: missingSkill }));
  if (!failed) lines.push(...reasons);
  return lines.join('\n');
}
