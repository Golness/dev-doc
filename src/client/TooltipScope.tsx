import * as React from 'react';
import { createPortal } from 'react-dom';
import { DefaultsContext } from './DefaultsContext';
import { useAnchoredSurface } from './useAnchoredSurface';
import css from './controls.module.css';

function tipTarget(target: EventTarget | null) {
  return target instanceof window.Element ? target.closest<HTMLElement>('[data-devdoc-tip]') : null;
}

/** React capture includes portalled menus and dialogs without listening to other plugins. */
export function TooltipScope({
  className,
  children,
}: React.PropsWithChildren<{ className: string }>) {
  const { ui } = React.useContext(DefaultsContext);
  const [active, setActive] = React.useState<HTMLElement | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => clearTimeout(timer.current);
  const close = React.useCallback(() => {
    clearTimeout(timer.current);
    setActive(null);
  }, []);
  const show = (target: HTMLElement | null) => {
    close();
    if (!target?.dataset.devdocTip) return;
    timer.current = setTimeout(() => {
      if (target.isConnected && target.dataset.devdocTip && target.getClientRects().length) {
        document.dispatchEvent(new window.CustomEvent('devdoc:help'));
        setActive(target);
      }
    }, 400);
  };
  React.useEffect(() => {
    document.addEventListener('devdoc:help', close);
    return () => {
      document.removeEventListener('devdoc:help', close);
      clearTimeout(timer.current);
    };
  }, [close]);
  return (
    <div
      className={className}
      onPointerOverCapture={(event) => {
        const target = tipTarget(event.target);
        if (
          target &&
          target !== tipTarget(event.relatedTarget) &&
          event.pointerType !== 'touch' &&
          window.matchMedia('(any-hover: hover)').matches
        )
          show(target);
      }}
      onPointerOutCapture={(event) => {
        const target = tipTarget(event.target);
        if (target && target !== tipTarget(event.relatedTarget)) {
          cancel();
          if (active === target) timer.current = setTimeout(close, ui.hoverLeaveMs);
        }
      }}
      onFocusCapture={(event) => {
        if (event.target.matches(':focus-visible')) show(tipTarget(event.target));
      }}
      onBlurCapture={close}
      onPointerDownCapture={close}
      onKeyDownCapture={close}
    >
      {children}
      {active && <Tooltip target={active} close={close} cancel={cancel} />}
    </div>
  );
}

function Tooltip({
  target,
  close,
  cancel,
}: {
  target: HTMLElement;
  close: () => void;
  cancel: () => void;
}) {
  const { ui } = React.useContext(DefaultsContext);
  const surface = React.useRef<HTMLDivElement>(null);
  const anchor = React.useMemo(() => ({ current: target }), [target]);
  const position = useAnchoredSurface(true, anchor, surface, close, {
    width: ui.helpWidthPx,
    fitContent: true,
  });
  const id = React.useId();
  React.useLayoutEffect(() => {
    // Hover can open a tooltip while focus is still on the document body.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener('keydown', escape, true);
    const observer = new window.MutationObserver(close);
    observer.observe(target, { attributes: true, attributeFilter: ['data-devdoc-tip'] });
    const describe =
      target.getAttribute('aria-label') !== target.dataset.devdocTip &&
      !target.closest('[contenteditable]') &&
      !target.hasAttribute('aria-description');
    if (describe) {
      const existing = target.getAttribute('aria-describedby');
      target.setAttribute('aria-describedby', [existing, id].filter(Boolean).join(' '));
    }
    return () => {
      document.removeEventListener('keydown', escape, true);
      observer.disconnect();
      if (!describe) return;
      const ids = target.getAttribute('aria-describedby')?.split(/\s+/) ?? [];
      if (!ids.includes(id)) return;
      const rest = ids.filter((value) => value !== id).join(' ');
      if (rest) target.setAttribute('aria-describedby', rest);
      else target.removeAttribute('aria-describedby');
    };
  }, [target, close, id]);
  return createPortal(
    <div
      ref={surface}
      id={id}
      role="tooltip"
      style={position}
      className={css.helpSurface}
      onPointerEnter={cancel}
      onPointerLeave={close}
    >
      {target.dataset.devdocTip}
    </div>,
    target.closest('dialog') ?? document.body,
  );
}
