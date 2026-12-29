import { DefaultsContext } from './DefaultsContext';
import * as React from 'react';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { Button } from './Controls';
import { useAnchoredSurface } from './useAnchoredSurface';
import css from './controls.module.css';

/** Supplemental field help stays outside scrolling forms and supports focus and touch. */
export function FieldHelp({
  id,
  label,
  text,
}: {
  id: string;
  label: string;
  text: React.ReactNode;
}) {
  const { ui } = React.useContext(DefaultsContext);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const position = useAnchoredSurface(open, anchor, surface, () => setOpen(false), {
    avoidField: true,
    width: ui.helpWidthPx,
  });
  const show = () => {
    document.dispatchEvent(new window.CustomEvent('devdoc:help', { detail: id }));
    clearTimeout(timer.current);
    setOpen(true);
  };
  const hide = () => {
    clearTimeout(timer.current);
    if (!anchor.current?.contains(document.activeElement)) {
      timer.current = setTimeout(() => setOpen(false), ui.hoverLeaveMs);
    }
  };
  useEffect(() => {
    const other = (event: Event) => {
      if (event instanceof window.CustomEvent && event.detail !== id) {
        clearTimeout(timer.current);
        setOpen(false);
      }
    };
    document.addEventListener('devdoc:help', other);
    return () => document.removeEventListener('devdoc:help', other);
  }, [id]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [open]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <>
      <span ref={anchor} className={css.helpAnchor}>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={label}
          aria-describedby={id}
          onFocus={show}
          onBlur={() => setOpen(false)}
          onClick={show}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'touch' && window.matchMedia('(any-hover: hover)').matches) {
              clearTimeout(timer.current);
              timer.current = setTimeout(show, 400);
            }
          }}
          onPointerLeave={hide}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6" />
            <path d="M8 7v5M8 4v1" />
          </svg>
        </Button>
      </span>
      {!open && (
        <span className={css.helpDescription} id={id}>
          {text}
        </span>
      )}
      {open &&
        createPortal(
          <div
            ref={surface}
            id={id}
            role="tooltip"
            style={position}
            className={css.helpSurface}
            onPointerEnter={show}
            onPointerLeave={hide}
          >
            {text}
          </div>,
          anchor.current?.closest('dialog') ?? document.body,
        )}
    </>
  );
}
