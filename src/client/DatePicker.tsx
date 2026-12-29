import * as React from 'react';
import { Button, Input } from './Controls';
import { createPortal } from 'react-dom';
import { useAnchoredSurface } from './useAnchoredSurface';
import { useOutsideDismiss } from './surfaceEvents';
import surfaceCss from './select.module.css';
import { Icon } from './Icon';
import type { Translate } from './locale';
import css from './controls.module.css';

/** Encode the local calendar date, avoiding UTC conversion across timezone boundaries. */
export function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export function parseDate(value: string, minYear: number, maxYear: number): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return year >= minYear && year <= maxYear && dateKey(date) === value ? date : null;
}

/** Keep the calendar in its field's focus scope, including inside a modal form. */
export function DatePicker({
  id,
  value,
  label,
  optional,
  onChange,
  disabled,
  minYear = 1000,
  maxYear = 9999,
  t,
}: {
  id: string;
  value: string;
  label?: string;
  optional?: boolean;
  onChange: (value: string) => void;
  disabled?: boolean;
  minYear?: number;
  maxYear?: number;
  t: Translate;
}) {
  const invalid = !(optional && !value) && !parseDate(value, minYear, maxYear);
  const inRange = (date: Date) => date.getFullYear() >= minYear && date.getFullYear() <= maxYear;
  function initialDate() {
    const today = new Date();
    return (
      parseDate(value, minYear, maxYear) ??
      (inRange(today) ? today : new Date(today.getFullYear() < minYear ? minYear : maxYear, 0, 1))
    );
  }
  const [open, setOpen] = React.useState(false);
  const [cursor, setCursor] = React.useState(initialDate);
  const anchor = React.useRef<HTMLDivElement>(null);
  const grid = React.useRef<HTMLDivElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const opener = React.useRef<HTMLElement | null>(null);
  const visible = open && !disabled;
  const hide = () => setOpen(false);
  const position = useAnchoredSurface(visible, anchor, surface, hide, {
    align: 'start',
    width: 324,
  });
  useOutsideDismiss(visible, surface, hide, anchor);
  function close() {
    hide();
    opener.current?.focus({ preventScroll: true });
  }
  React.useLayoutEffect(() => {
    if (visible && position.visibility === 'visible')
      grid.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
  }, [visible, position.visibility]);
  const focusPending = React.useRef(false);
  const move = (date: Date) => {
    if (!inRange(date)) {
      return;
    }
    focusPending.current = true;
    setCursor(date);
  };
  React.useLayoutEffect(() => {
    if (open && focusPending.current) {
      grid.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
      focusPending.current = false;
    }
  }, [open, cursor]);
  React.useEffect(() => {
    if (disabled) {
      setOpen(false);
    }
  }, [disabled]);
  React.useEffect(() => {
    setOpen(false);
  }, [minYear, maxYear]);
  const month = (delta: number) => {
    const target = new Date(cursor.getFullYear(), cursor.getMonth() + delta, 1);
    target.setDate(
      Math.min(
        cursor.getDate(),
        new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate(),
      ),
    );
    move(target);
  };
  const choose = (date: Date) => {
    if (!inRange(date)) return;
    onChange(dateKey(date));
    close();
  };
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const offset = (first.getDay() + 6) % 7;
  const count = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const weeks = Math.ceil((offset + count) / 7);
  return (
    <>
      <div ref={anchor} className={css.dateField}>
        <Input
          id={id}
          value={value}
          aria-label={label ?? t('date')}
          disabled={disabled}
          maxLength={10}
          inputMode="numeric"
          autoComplete="off"
          placeholder="YYYY-MM-DD"
          aria-invalid={invalid || undefined}
          aria-describedby={id + '-error'}
          onChange={(event) =>
            onChange(event.target.value.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'))
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.altKey && event.key === 'ArrowDown') {
              event.preventDefault();
              opener.current = event.currentTarget;
              setCursor(initialDate());
              setOpen(true);
            }
          }}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          className={css.dateTrigger}
          disabled={disabled}
          aria-haspopup="grid"
          aria-controls={visible ? id + '-grid' : undefined}
          aria-expanded={visible}
          aria-label={label ?? t('date')}
          onClick={(event) => {
            opener.current = event.currentTarget;
            setCursor(initialDate());
            setOpen(!open);
          }}
        >
          <Icon kind="calendar" size={16} />
        </Button>
      </div>
      <span className={css.dateError} id={id + '-error'}>
        {invalid && t('deskDateInvalid')}
      </span>
      {visible &&
        createPortal(
          <div
            ref={surface}
            className={surfaceCss.surface + ' ' + surfaceCss.popover}
            role="group"
            aria-label={label ?? t('date')}
            style={position}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              close();
            }}
          >
            <div className={css.calendar}>
              <div className={css.calendarHeader}>
                <Button
                  size="sm"
                  variant="ghost"
                  iconOnly
                  aria-label={t('calendarPrevious')}
                  disabled={cursor.getFullYear() === minYear && cursor.getMonth() === 0}
                  onClick={() => month(-1)}
                >
                  <Icon kind="chevronLeft" />
                </Button>
                <strong aria-live="polite">
                  {t('calendarMonth', { year: cursor.getFullYear(), month: cursor.getMonth() + 1 })}
                </strong>
                <Button
                  size="sm"
                  variant="ghost"
                  iconOnly
                  aria-label={t('calendarNext')}
                  disabled={cursor.getFullYear() === maxYear && cursor.getMonth() === 11}
                  onClick={() => month(1)}
                >
                  <Icon kind="chevronRight" />
                </Button>
              </div>
              <div className={css.calendarWeek} aria-hidden="true">
                {t('calendarWeekdays')
                  .split(',')
                  .map((day) => (
                    <span key={day}>{day}</span>
                  ))}
              </div>
              <div
                id={id + '-grid'}
                ref={grid}
                role="grid"
                aria-label={label ?? t('date')}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) {
                    return;
                  }
                  const delta: Record<string, number> = {
                    ArrowLeft: -1,
                    ArrowRight: 1,
                    ArrowUp: -7,
                    ArrowDown: 7,
                  };
                  const step = delta[event.key];
                  if (step !== undefined || event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    const target = new Date(cursor);
                    // The grid starts on Monday; Date.getDay() starts on Sunday.
                    const weekdayOffset = (cursor.getDay() + 6) % 7;
                    let dayOffset = step;
                    if (dayOffset === undefined) {
                      dayOffset = event.key === 'Home' ? -weekdayOffset : 6 - weekdayOffset;
                    }
                    target.setDate(target.getDate() + dayOffset);
                    move(target);
                  } else if (event.key === 'PageUp' || event.key === 'PageDown') {
                    event.preventDefault();
                    month((event.key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1));
                  }
                }}
              >
                {Array.from({ length: weeks }, (_, row) => (
                  <div key={row} role="row" className={css.calendarWeek}>
                    {Array.from({ length: 7 }, (_, column) => {
                      const day = row * 7 + column - offset + 1;
                      if (day < 1 || day > count) {
                        return <span key={column} role="gridcell" />;
                      }
                      const date = new Date(cursor.getFullYear(), cursor.getMonth(), day);
                      const key = dateKey(date);
                      return (
                        <Button
                          key={column}
                          size="sm"
                          variant="ghost"
                          role="gridcell"
                          aria-label={key}
                          aria-selected={key === value}
                          aria-current={key === dateKey(new Date()) ? 'date' : undefined}
                          data-initial-focus={day === cursor.getDate() || undefined}
                          tabIndex={day === cursor.getDate() ? 0 : -1}
                          onClick={() => choose(date)}
                        >
                          {day}
                        </Button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
            <div className={css.calendarActions}>
              <Button
                variant="ghost"
                disabled={!inRange(new Date())}
                onClick={() => choose(new Date())}
              >
                {t('calendarToday')}
              </Button>
              <Button onClick={close}>{t('cancel')}</Button>
            </div>
          </div>,
          anchor.current?.closest('dialog') ?? document.body,
        )}
    </>
  );
}
