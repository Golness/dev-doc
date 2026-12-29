import type { Translate } from './locale';
export function writingProgressLabels(t: Translate) {
  return {
    preparing: t('writingStage_preparing'),
    generating: t('writingStage_generating'),
    idle: t('writingIdle'),
    idleHelp: t('writingIdleHelp'),
    stop: t('stopWriting'),
  };
}

export function ruleProgressLabels(t: Translate) {
  return {
    preparing: t('rulePreparing'),
    generating: t('ruleGenerating'),
    idle: t('ruleIdle'),
    idleHelp: t('ruleIdleHelp'),
    stop: t('ruleStop'),
  };
}
