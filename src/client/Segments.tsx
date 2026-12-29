import * as React from 'react';
import { Button } from './Controls';
import css from './controls.module.css';

export function Segments<T extends string>({
  options,
  value,
  label,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly {
    value: T;
    label: string;
    disabled?: boolean;
    changed?: boolean;
    icon?: React.ReactNode;
  }[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className={css.segments} role="group" aria-label={label}>
      {options.map((item) => (
        <Button
          key={item.value}
          shape="segment"
          variant="ghost"
          size="sm"
          disabled={disabled || item.disabled}
          aria-pressed={value === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.changed && <span aria-hidden="true" className={css.marker} />}
          {item.icon}
          {item.label}
        </Button>
      ))}
    </div>
  );
}
