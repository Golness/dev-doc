import * as React from 'react';
import { Button, Input } from './Controls';
import { FieldHelp } from './FieldHelp';
import type { Translate } from './locale';
import css from './settings.module.css';

export function TimeoutField({
  id,
  t,
  label,
  help,
  bounds,
  value,
  onChange,
  disabled,
}: {
  id: string;
  t: Translate;
  label: string;
  help: string;
  bounds: { min: number; max: number; default: number };
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const number = Number(value);
  const valid = Number.isInteger(number) && number >= bounds.min && number <= bounds.max;
  return (
    <div className={css.field}>
      <div className={css.title}>
        <label htmlFor={id}>{label}</label>
        <FieldHelp label={t('settingHelp', { field: label })} id={id + '-hint'} text={help} />
      </div>
      <div className={css.numberControl}>
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          min={bounds.min}
          max={bounds.max}
          step={1}
          value={value}
          disabled={disabled}
          required
          aria-invalid={!valid}
          aria-describedby={id + '-range'}
          onChange={(event) => onChange(event.target.value)}
        />
        <small>
          {valid ? number / 1000 : '—'} {t('deskTime')}
        </small>
        <Button
          disabled={disabled || value === String(bounds.default)}
          size="sm"
          variant="ghost"
          aria-label={label + ' · ' + t('timeoutReset')}
          onClick={() => onChange(String(bounds.default))}
        >
          {t('timeoutReset')}
        </Button>
      </div>
      <small className={css.timeoutHelp} id={id + '-range'} role={valid ? undefined : 'alert'}>
        {help}
      </small>
    </div>
  );
}
