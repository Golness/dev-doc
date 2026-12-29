import { useOutsideDismiss } from './surfaceEvents';
import * as React from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredSurface } from './useAnchoredSurface';
import css from './select.module.css';

const MENU_WIDTH_PX = 196;

/** Context actions follow the pointer. Button menus follow their trigger as the layout changes. */
export function ContextMenu({
  anchor: element,
  point,
  label,
  onClose,
  children,
}: React.PropsWithChildren<{
  anchor: HTMLElement;
  point?: { x: number; y: number };
  label?: string;
  onClose: () => void;
}>) {
  const anchor = React.useRef<HTMLElement | null>(element);
  anchor.current = element;
  const surface = React.useRef<HTMLDivElement>(null);
  const position = useAnchoredSurface(true, anchor, surface, onClose, {
    align: 'start',
    point,
    width: MENU_WIDTH_PX,
  });
  React.useLayoutEffect(() => {
    if (position.visibility !== 'visible') return;
    const panel = surface.current;
    panel?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [position.visibility]);
  useOutsideDismiss(true, surface, onClose, point ? undefined : anchor);
  return createPortal(
    <div
      role="menu"
      aria-label={label}
      ref={surface}
      className={css.surface}
      style={position}
      onKeyDown={(event) => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)'),
          );
          if (items.length === 0) return;
          event.preventDefault();
          const index = items.findIndex((item) => item === document.activeElement);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : index + (event.key === 'ArrowDown' ? 1 : -1);
          items[(next + items.length) % items.length]?.focus();
        }
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
          }
          // Restore the anchor before the browser computes the ordinary Tab destination.
          if (element.isConnected) element.focus({ preventScroll: true });
          onClose();
        }
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
