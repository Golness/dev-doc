import * as React from 'react';
import { createPortal } from 'react-dom';
import { observeSurface, verticalPlacement } from './surfaceEvents';
import { Button } from './Controls';
import { ActionBar } from './ActionBar';
import type { Translate } from './locale';
import css from './modal.module.css';

/** Native modal ownership supplies focus containment, background inertness and top-layer stacking. */
export function Modal({
  title,
  titleIcon,
  step,
  anchor,
  headerAction,
  busy = false,
  showCancel = false,
  onClose,
  t,
  children,
  footer,
  size = 'default',
}: {
  title: string;
  step?: string;
  anchor?: React.RefObject<HTMLElement | null>;
  titleIcon?: React.ReactNode;
  headerAction?: React.ReactNode;
  busy?: boolean;
  showCancel?: boolean;
  onClose: () => void;
  t: Translate;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: 'default' | 'picker' | 'widePicker' | 'wide' | 'large' | 'full' | 'formDialog' | 'compact';
}) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const id = React.useId();
  React.useLayoutEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement;
    dialog?.showModal();
    const target = anchor?.current;
    const stop =
      dialog && target
        ? observeSurface(
            target,
            dialog,
            () => {
              const rect = target.getBoundingClientRect();
              const edge = 12;
              const body = dialog.querySelector<HTMLElement>('.' + css.body);
              const hidden = body ? Math.max(0, body.scrollHeight - body.clientHeight) : 0;
              const { top, maxHeight } = verticalPlacement(
                rect,
                dialog.offsetHeight + hidden,
                Infinity,
                edge,
                6,
              );
              const left = Math.max(
                edge,
                Math.min(innerWidth - dialog.offsetWidth - edge, rect.right - dialog.offsetWidth),
              );
              dialog.style.maxHeight = maxHeight + 'px';
              dialog.style.left = left + 'px';
              dialog.style.top = top + 'px';
            },
            onClose,
          )
        : undefined;
    return () => {
      stop?.();
      dialog?.close();
      if (previous instanceof window.HTMLElement && previous.isConnected) {
        previous.focus();
      }
    };
  }, []);
  React.useLayoutEffect(() => {
    const dialog = ref.current;
    const initial = dialog?.querySelector<HTMLElement>('[data-initial-focus]:not(:disabled)');
    if (initial) initial.focus();
    else if (step) dialog?.querySelector<HTMLElement>('button:enabled, input:enabled')?.focus();
  }, [step]);
  return createPortal(
    <dialog
      ref={ref}
      data-anchored={!!anchor}
      className={`${css.dialog} ${size === 'widePicker' ? css.wide + ' ' + css.picker : size === 'default' ? '' : css[size]}`}
      aria-labelledby={id}
      aria-modal="true"
      aria-busy={busy}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) {
          return;
        }
        if (event.key === 'Escape') {
          event.stopPropagation();
        }
        if (event.key !== 'Tab') {
          return;
        }
        const controls = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button, input, textarea, select, summary, a[href], [contenteditable="true"], [tabindex]',
          ),
        ].filter(
          (element) =>
            element.tabIndex >= 0 &&
            !element.matches(':disabled') &&
            element.getClientRects().length > 0,
        );
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) {
          onClose();
        }
      }}
      onClick={(event) => {
        if (event.target !== ref.current || busy) {
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        ) {
          onClose();
        }
      }}
    >
      <header className={css.header}>
        <h2 id={id}>
          {titleIcon}
          {title}
        </h2>
        {headerAction}
      </header>
      <div className={css.body}>{children}</div>
      <ActionBar placement="modal">
        {showCancel && footer && (
          <Button data-initial-focus disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
        )}
        {footer ?? (
          <Button disabled={busy} onClick={onClose}>
            {t('close')}
          </Button>
        )}
      </ActionBar>
    </dialog>,
    document.body,
  );
}

/** The owner decides which state to reset and where to navigate after confirmation. */
export function DiscardDialog({
  t,
  title,
  message,
  onCancel,
  onDiscard,
  blockedReason,
}: {
  t: Translate;
  title?: string;
  message?: string;
  onCancel: () => void;
  onDiscard: () => void;
  blockedReason?: string;
}) {
  return (
    <Modal
      t={t}
      size="compact"
      title={title ?? t('discardChanges')}
      onClose={onCancel}
      footer={
        <>
          <Button data-initial-focus onClick={onCancel}>
            {t('cancel')}
          </Button>
          <Button tone="danger" disabled={!!blockedReason} onClick={onDiscard}>
            {t('discardChanges')}
          </Button>
        </>
      }
    >
      <p>{message ?? t('discardHint')}</p>
      {blockedReason && <p role="alert">{blockedReason}</p>}
    </Modal>
  );
}
