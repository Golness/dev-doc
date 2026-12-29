import * as React from 'react';
import { Icon } from './Icon';
import { Modal } from './Modal';
import { Button } from './Controls';
import { SearchField } from './SearchField';
import type { Translate } from './locale';
import css from './modal.module.css';

interface Option {
  value: string;
  label: string;
  title?: string;
  detail?: string;
}

/** Toolbar values open a searchable modal; selecting a row commits exactly that value. */
export function Picker({
  opened = false,
  onDismiss,
  onCancel,
  icon,
  filters,
  extra,
  id,
  label,
  placeholder,
  value,
  options,
  disabled,
  onChange,
  t,
}: {
  opened?: boolean;
  onCancel?: () => void;
  onDismiss?: () => void;
  icon?: React.ReactNode;
  extra?: React.ReactNode | ((close: () => void) => React.ReactNode);
  filters?: { label: string; values: readonly string[]; empty?: string }[];
  id: string;
  label: string;
  placeholder: string;
  value: string;
  options: Option[];
  disabled?: boolean;
  onChange: (value: string) => void;
  t: Translate;
}) {
  const [shown, setShown] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState(0);
  const selected = options.find((option) => option.value === value);
  const signature = JSON.stringify(options.map((option) => option.value).sort());
  React.useEffect(() => {
    setShown(false);
  }, [disabled, value, signature]);
  React.useEffect(() => {
    if (opened) {
      setFilter(0);
      setQuery('');
    }
  }, [opened]);
  const filtered = options
    .filter((option) => !filter || filters?.[filter - 1]?.values.includes(option.value))
    .filter((option) =>
      `${option.label} ${option.title ?? ''} ${option.value} ${option.detail ?? ''}`
        .toLocaleLowerCase()
        .includes(query.toLocaleLowerCase()),
    );
  return (
    <>
      {!onDismiss && (
        <Button
          variant="value"
          size="sm"
          id={id}
          className={css.value}
          disabled={disabled}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={shown || opened}
          data-value={value}
          tooltip={selected?.title ?? selected?.label ?? placeholder}
          onClick={() => {
            setFilter(0);
            setQuery('');
            setShown(true);
          }}
        >
          {icon}
          <span>{selected?.label ?? placeholder}</span>
          <Icon kind="arrowDown" size={14} />
        </Button>
      )}
      {(shown || opened || onDismiss) && (
        <Modal
          size="picker"
          title={label}
          t={t}
          onClose={
            onDismiss ??
            (() => {
              setShown(false);
              onCancel?.();
            })
          }
        >
          <div className={css.pickerTools}>
            <SearchField
              inline
              initialFocus
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter' && !disabled && filtered.length) {
                  event.preventDefault();
                  setShown(false);
                  onChange(filtered[0].value);
                }
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  event.currentTarget
                    .closest('dialog')
                    ?.querySelector<HTMLButtonElement>('[data-option-value]')
                    ?.focus();
                }
              }}
              label={t('searchOptions')}
              clearLabel={t('clearFilters')}
              value={query}
              onChange={setQuery}
            />
            {(filters || extra) && (
              <div className={css.pickerChips}>
                {filters &&
                  [t('all'), ...filters.map((item) => item.label)].map((label, i) => (
                    <Button
                      variant="ghost"
                      size="sm"
                      key={label}
                      aria-pressed={filter === i}
                      onClick={() => setFilter(i)}
                    >
                      {label}
                    </Button>
                  ))}
                {typeof extra === 'function'
                  ? extra(() => {
                      setShown(false);
                      onCancel?.();
                    })
                  : extra}
              </div>
            )}
          </div>
          <div
            onKeyDown={(event) => {
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
              const rows = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-option-value]'),
              );
              const i = rows.findIndex((row) => row === document.activeElement);
              event.preventDefault();
              rows[
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? rows.length - 1
                    : i + (event.key === 'ArrowDown' ? 1 : -1)
              ]?.focus();
            }}
            className={css.list}
            role="group"
            aria-label={label}
          >
            {filtered.map((option) => (
              <Button
                key={option.value}
                variant="ghost"
                shape="row"
                className={css.option}
                aria-pressed={option.value === value}
                disabled={disabled}
                aria-label={option.detail !== undefined ? option.value : undefined}
                data-option-value={option.value}
                tooltip={option.title ?? option.label}
                onClick={() => {
                  if (!disabled && options.some((item) => item.value === option.value)) {
                    setShown(false);
                    onChange(option.value);
                  }
                }}
              >
                <span className={css.optionText}>
                  <span>{option.label}</span>
                  {option.detail && <small>{option.detail}</small>}
                  {option.title && <small>{option.title}</small>}
                </span>
                {option.value === value && <Icon kind="check" size={16} />}
              </Button>
            ))}
            {!filtered.length && (
              <p role="status">{filters?.[filter - 1]?.empty ?? t('noOptions')}</p>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
