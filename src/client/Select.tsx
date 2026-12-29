import { SearchField } from './SearchField';
import { observeDropdown } from './dropdownPosition';
import { useOutsideDismiss } from './surfaceEvents';
import * as React from 'react';
import { DefaultsContext } from './DefaultsContext';
import { createPortal } from 'react-dom';
import type { Translate } from './locale';
import css from './select.module.css';

interface Option {
  group?: string;
  value: string;
  label: string;
  title?: string;
  disabled?: boolean;
}

interface Props {
  describedBy?: string;
  invalid?: boolean;
  searchable?: boolean;
  id: string;
  label: string;
  value: string;
  placeholder: string;
  options: Option[];
  disabled?: boolean;
  onChange: (value: string) => void;
  t: Translate;
}

/** Selection and keyboard navigation stay local to the listbox. */
export function Select({
  describedBy,
  invalid,
  id,
  label,
  value,
  placeholder,
  options,
  disabled,
  onChange,
  t,
  searchable: alwaysSearch,
}: Props) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const trigger = React.useRef<HTMLButtonElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const search = React.useRef<HTMLInputElement>(null);
  const selected = options.find((option) => option.value === value);
  const { selectSearchThreshold, selectMinWidthPx, selectMaxHeightPx } =
    React.useContext(DefaultsContext).ui;
  const searchable = alwaysSearch || options.length >= selectSearchThreshold;
  const filtered = options.filter((option) =>
    [option.label, option.title, option.group].some((text) =>
      text?.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    ),
  );
  const signature = JSON.stringify(options.map((option) => [option.value, option.disabled]));
  React.useEffect(() => {
    setOpen(false);
    setQuery('');
  }, [disabled, value, signature, searchable]);

  useOutsideDismiss(open, surface, () => setOpen(false), trigger);
  React.useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const anchor = trigger.current;
    const menu = surface.current;
    if (!anchor || !menu) {
      return;
    }
    const stop = observeDropdown(anchor, menu, () => setOpen(false), {
      minWidth: selectMinWidthPx,
      maxHeight: selectMaxHeightPx,
    });
    const current = menu.querySelector<HTMLElement>('[aria-selected="true"]:not(:disabled)');
    current?.scrollIntoView?.({ block: 'nearest' });
    const focus = searchable
      ? search.current
      : (current ?? menu.querySelector<HTMLElement>('[role="option"]:not(:disabled)'));
    focus?.focus();
    return () => {
      stop();
      // Restore only when focus still belongs to this menu; never steal outside focus.
      if (menu.contains(document.activeElement) && anchor.isConnected) {
        anchor.focus();
      }
    };
  }, [open, searchable, selectMinWidthPx, selectMaxHeightPx]);

  function choose(option: Option) {
    if (disabled || option.disabled || !options.some((item) => item.value === option.value)) {
      return;
    }
    trigger.current?.focus();
    setOpen(false);
    setQuery('');
    onChange(option.value);
  }

  function keyboard(event: React.KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      trigger.current?.focus();
      setOpen(false);
      setQuery('');
      return;
    }
    if (event.key === 'Tab') {
      const clear = search.current?.parentElement?.querySelector('button');
      if (clear && (event.shiftKey ? event.target === clear : event.target === search.current)) {
        event.stopPropagation();
        return;
      }
      // Put the browser's next Tab step back in the trigger's document order.
      trigger.current?.focus();
      setOpen(false);
      setQuery('');
      return;
    }
    const inSearch = event.target === search.current;
    const rows = [
      ...(surface.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ??
        []),
    ];
    if (
      ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) &&
      !(inSearch && ['Home', 'End'].includes(event.key))
    ) {
      event.preventDefault();
      event.stopPropagation();
      const current = rows.findIndex((row) => row === document.activeElement);
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? rows.length - 1
            : current < 0
              ? event.key === 'ArrowUp'
                ? rows.length - 1
                : 0
              : (current + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows[next]?.focus();
      rows[next]?.scrollIntoView?.({ block: 'nearest' });
    } else if (inSearch && event.key === 'Enter') {
      event.preventDefault();
      const first = filtered.find((option) => !option.disabled);
      if (first) {
        choose(first);
      }
    } else if (
      !inSearch &&
      event.key.length === 1 &&
      event.key !== ' ' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      rows
        .find((row) =>
          row.textContent?.trim().toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()),
        )
        ?.focus();
    }
  }

  return (
    <>
      <button
        id={id}
        type="button"
        className={css.trigger}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        data-value={value}
        data-devdoc-tip={selected?.title ?? selected?.label ?? placeholder}
        disabled={disabled}
        ref={trigger}
        onClick={() => {
          setQuery('');
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (!event.nativeEvent.isComposing && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
            event.preventDefault();
            setQuery('');
            setOpen(true);
          }
        }}
      >
        <span className={css.label}>{selected?.label ?? placeholder}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div className={css.surface} data-list-owner={id} ref={surface} onKeyDown={keyboard}>
            {searchable && (
              <div className={css.searchRow}>
                <SearchField
                  inline
                  label={t('searchOptions')}
                  clearLabel={t('clearFilters')}
                  value={query}
                  onChange={setQuery}
                  inputRef={search}
                />
              </div>
            )}
            <div id={`${id}-list`} role="listbox" aria-label={label} className={css.list}>
              {filtered.map((option, index) => (
                <React.Fragment key={option.value}>
                  {option.group && filtered[index - 1]?.group !== option.group && (
                    <span className={css.group} role="presentation">
                      {option.group}
                    </span>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={option.value === value}
                    tabIndex={-1}
                    key={option.value}
                    data-devdoc-tip={option.title ?? option.label}
                    aria-description={option.title}
                    disabled={option.disabled}
                    className={css.option}
                    onClick={() => choose(option)}
                  >
                    <span className={css.label}>{option.label}</span>
                    <span className={css.mark} aria-hidden="true">
                      {option.value === value ? '✓' : ''}
                    </span>
                  </button>
                </React.Fragment>
              ))}
            </div>
            {!filtered.length && (
              <div className={css.empty} role="status">
                {t('noOptions')}
              </div>
            )}
          </div>,
          trigger.current?.closest('dialog') ?? document.body,
        )}
    </>
  );
}
