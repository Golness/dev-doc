import * as React from 'react';
import { Button } from './Controls';
import { observeDropdown } from './dropdownPosition';
import css from './controls.module.css';
import select from './select.module.css';

/** Native popovers stay above both the editor's scrolling toolbar and a modal dialog. */
export function SplitButton({
  label,
  optionsLabel,
  alternative,
  disabled,
  busyLabel,
  size,
  variant,
  onPrimary,
  onAlternative,
}: {
  label: string;
  optionsLabel: string;
  alternative: React.ReactNode;
  disabled: boolean;
  busyLabel?: string;
  size: 'sm' | 'md';
  variant: 'primary' | 'outline';
  onPrimary: () => void;
  onAlternative: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const group = React.useRef<HTMLDivElement>(null);
  const button = React.useRef<HTMLButtonElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const id = React.useId();
  React.useLayoutEffect(() => {
    const anchor = group.current,
      menu = surface.current;
    if (!open || disabled || !anchor || !menu) return;
    const closed = () => {
      if (!menu.matches(':popover-open')) setOpen(false);
    };
    menu.setAttribute('popover', 'auto');
    menu.addEventListener('toggle', closed);
    menu.showPopover();
    const stop = observeDropdown(anchor, menu, () => setOpen(false), { edge: 8 });
    menu.querySelector('button')?.focus({ preventScroll: true });
    return () => {
      stop();
      menu.removeEventListener('toggle', closed);
      if (menu.matches(':popover-open')) menu.hidePopover();
    };
  }, [open, disabled]);
  React.useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  return (
    <div className={css.splitAction} ref={group}>
      <Button
        size={size}
        variant={variant}
        disabled={disabled}
        onClick={() => {
          setOpen(false);
          onPrimary();
        }}
      >
        {busyLabel ?? label}
      </Button>
      <Button
        ref={button}
        variant={variant}
        size={size}
        iconOnly
        disabled={disabled}
        aria-label={optionsLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </Button>
      {open && (
        <div
          id={id}
          role="menu"
          aria-label={label}
          className={select.surface}
          ref={surface}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
              button.current?.focus();
            } else if (e.key === 'Tab') setOpen(false);
          }}
        >
          <Button
            role="menuitem"
            variant="ghost"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              button.current?.focus();
              onAlternative();
            }}
          >
            {alternative}
          </Button>
        </div>
      )}
    </div>
  );
}
