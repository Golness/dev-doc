import * as React from 'react';
import { Input, Button } from './Controls';
import { Icon } from './Icon';
import css from './controls.module.css';

export function SearchField({
  value,
  label,
  clearLabel,
  clearable = !!value,
  onChange,
  onClear,
  inline = false,
  type = 'text',
  initialFocus = false,
  autoFocus = false,
  inputRef,
  onKeyDown,
  disabled = false,
}: {
  value: string;
  label: string;
  clearLabel: string;
  clearable?: boolean;
  onChange: (value: string) => void;
  onClear?: () => void;
  inline?: boolean;
  type?: 'text' | 'search';
  initialFocus?: boolean;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  disabled?: boolean;
}) {
  const local = React.useRef<HTMLInputElement>(null);
  const field = inputRef ?? local;
  const control = (
    <Input
      ref={field}
      type={type}
      disabled={disabled}
      aria-label={label}
      placeholder={label}
      value={value}
      data-initial-focus={initialFocus || undefined}
      autoFocus={autoFocus}
      onKeyDown={onKeyDown}
      onChange={(e) => onChange(e.target.value)}
      endAction={
        clearable && (
          <Button
            size="sm"
            iconOnly
            variant="ghost"
            className={css.clearSearch}
            aria-label={clearLabel}
            tooltip={clearLabel}
            disabled={disabled}
            onClick={() => {
              if (onClear) onClear();
              else onChange('');
              field.current?.focus();
            }}
          >
            <Icon kind="close" size={14} />
          </Button>
        )
      }
    />
  );
  return inline ? control : <div className={css.search}>{control}</div>;
}
