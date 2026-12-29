import css from './controls.module.css';
import * as React from 'react';
import { Button, Input } from './Controls';
import type { Translate } from './locale';

type SecretFieldProps = {
  id: string;
  label: string;
  t: Translate;
  maxLength: number;
  value: string;
  disabled: boolean;
  stored: boolean;
  clearing: boolean;
  onChange: (value: string) => void;
  onClear: (clear: boolean) => void;
};

export function SecretFieldInput({
  id,
  label,
  t,
  maxLength,
  value,
  disabled,
  stored,
  clearing,
  onChange,
  onClear,
}: SecretFieldProps) {
  return (
    <div className={css.secretField}>
      <Input
        id={id}
        type="password"
        autoComplete="new-password"
        maxLength={maxLength}
        value={value}
        placeholder={clearing ? t('ovPendingClear') : stored ? '••••••••' : ''}
        disabled={disabled || clearing}
        onChange={(event) => onChange(event.target.value)}
      />
      {stored && (
        <Button
          size="sm"
          disabled={disabled || !!value}
          aria-label={t(clearing ? 'ovRestoreKey' : 'ovClearKey', { field: label })}
          onClick={() => onClear(!clearing)}
        >
          {t(clearing ? 'ovKeyKeep' : 'ovKeyClear')}
        </Button>
      )}
    </div>
  );
}
