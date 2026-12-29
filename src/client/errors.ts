import { settingsErrors } from '../shared/errors/settings';
import { ovErrors } from '../shared/errors/ov';
import { runErrors } from '../shared/errors/agent';
import { workspaceErrors } from '../shared/errors/workspace';
import { AppError } from '../shared/workspace';
import { dictionaries, type Translate } from './locale';

export function isRuleBlock(code?: string | null) {
  return code === runErrors.missingRules || code === workspaceErrors.invalidRuleFile;
}

export function isSettingsConflict(error: unknown) {
  return (
    error instanceof AppError &&
    (error.code === settingsErrors.settingsConflict || error.code === ovErrors.conflict)
  );
}

export function errorText(error: unknown, t: Translate): string {
  return t(
    error instanceof AppError && Object.hasOwn(dictionaries.en, error.code) ? error.code : 'error',
  );
}

export function writingFailure(error: unknown, t: Translate) {
  if (error instanceof AppError) {
    switch (error.code) {
      case runErrors.reasoningLoop:
        return t(error.code);
      case runErrors.startTimeout:
      case runErrors.executionTimeout:
        return t('writingTimeout');
      case runErrors.invalidCall:
        return t('writingLimit');
      case runErrors.invalidOutput:
      case runErrors.outputLimit:
      case runErrors.emptyResult:
        return t('writingOutput');
      case runErrors.busy:
        return t('probeBusy');
    }
    if (Object.values<string>(runErrors).includes(error.code))
      return t('writingFailed', { code: error.code });
  }
  return errorText(error, t);
}
