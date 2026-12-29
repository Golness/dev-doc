import * as React from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Controls';
import { useOutsideDismiss } from './surfaceEvents';
import { useAnchoredSurface } from './useAnchoredSurface';
import css from './select.module.css';

export function Popover({
  label,
  trigger,
  initiallyOpen,
  children,
  width = 276,
}: {
  label: string;
  trigger?: React.ReactNode;
  initiallyOpen?: boolean;
  width?: number;
  children: React.ReactNode | ((close: () => void) => React.ReactNode);
}) {
  const anchor = React.useRef<HTMLButtonElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const [open, setOpen] = React.useState(!!initiallyOpen);
  const id = React.useId();
  const hide = () => setOpen(false);
  const position = useAnchoredSurface(open, anchor, surface, hide, { width });
  useOutsideDismiss(open, surface, hide, anchor);
  function close() {
    hide();
    anchor.current?.focus({ preventScroll: true });
  }
  React.useLayoutEffect(() => {
    if (open && position.visibility === 'visible') {
      surface.current
        ?.querySelector<HTMLElement>('input:enabled,button:enabled')
        ?.focus({ preventScroll: true });
    }
  }, [open, position.visibility]);
  return (
    <>
      <Button
        ref={anchor}
        variant="ghost"
        size="sm"
        aria-label={label}
        tooltip={label}
        iconOnly={!!trigger}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {trigger ?? label}
      </Button>
      {open &&
        createPortal(
          <div
            id={id}
            ref={surface}
            role="group"
            aria-label={label}
            className={css.surface + ' ' + css.popover}
            style={position}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.defaultPrevented) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
              }
              if (
                event.key === 'Tab' &&
                event.target instanceof window.Node &&
                event.currentTarget.contains(event.target)
              ) {
                const stops = event.currentTarget.querySelectorAll(
                  'button:enabled,input:enabled,a[href]',
                );
                if (event.target === stops[event.shiftKey ? 0 : stops.length - 1]) close();
              }
            }}
          >
            {typeof children === 'function' ? children(close) : children}
          </div>,
          anchor.current?.closest('dialog') ?? document.body,
        )}
    </>
  );
}
