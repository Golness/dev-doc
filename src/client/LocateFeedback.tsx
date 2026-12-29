import * as React from 'react';
import { createPortal } from 'react-dom';
import type { Translate } from './locale';
import { Button } from './Controls';
import { useOutsideDismiss } from './surfaceEvents';
import { useAnchoredSurface } from './useAnchoredSurface';
import css from './select.module.css';

export function LocateFeedback({
  anchor,
  error,
  t,
  close,
  retry,
  choose,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  error: string;
  t: Translate;
  close: () => void;
  retry: () => void;
  choose: () => void;
}) {
  const surface = React.useRef<HTMLDivElement>(null);
  const style = useAnchoredSurface(true, anchor, surface, close, { width: 300 });
  useOutsideDismiss(true, surface, close, anchor);
  React.useLayoutEffect(() => {
    if (style.visibility === 'visible') surface.current?.focus({ preventScroll: true });
  }, [style.visibility]);
  return createPortal(
    <div
      role="dialog"
      aria-label={t('locate')}
      tabIndex={-1}
      className={css.surface + ' ' + css.popover}
      ref={surface}
      style={style}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          event.preventDefault();
          close();
          anchor.current?.focus();
        }
      }}
    >
      <span role="alert">{error}</span>
      <Button size="sm" variant="ghost" onClick={choose}>
        {t('chooseWorkspace')}
      </Button>
      <Button size="sm" variant="ghost" onClick={retry}>
        {t('locateRetry')}
      </Button>
    </div>,
    document.body,
  );
}
