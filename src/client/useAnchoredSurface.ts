import { observeSurface, verticalPlacement } from './surfaceEvents';
import * as React from 'react';

import { DefaultsContext } from './DefaultsContext';
import type { ClientDefaults } from '../shared/defaults';

/**
 * Position a body Portal outside the anchor's layout tree, initially hidden until measured.
 * Notify the owner when a placement pass finds a detached anchor; the owner closes the surface.
 * Closing or unmounting releases all viewport, scroll and resize subscriptions.
 */
export function useAnchoredSurface(
  open: boolean,
  anchor: React.RefObject<HTMLElement | null>,
  surface: React.RefObject<HTMLElement | null>,
  onDetached: () => void,
  {
    align = 'center',
    avoidField = false,
    width: requestedWidth,
    fitContent = false,
    ui,
    point,
  }: {
    align?: 'start' | 'center';
    avoidField?: boolean;
    width?: number;
    fitContent?: boolean;
    ui?: ClientDefaults['ui'];
    point?: { x: number; y: number };
  } = {},
): React.CSSProperties {
  const context = React.useContext(DefaultsContext);
  const { surfaceWidthPx, surfaceHeightPx, marginPx, gapPx } = ui ?? context.ui;
  const preferredWidth = requestedWidth ?? surfaceWidthPx;
  const [position, setPosition] = React.useState<React.CSSProperties>({ visibility: 'hidden' });
  const detached = React.useRef(onDetached);
  detached.current = onDetached;
  React.useLayoutEffect(() => {
    const trigger = anchor.current;
    const panel = surface.current;
    if (!open || !trigger || !panel) {
      return;
    }
    const place = () => {
      if (!trigger.isConnected) {
        detached.current();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const limit = Math.max(0, Math.min(preferredWidth, innerWidth - 2 * marginPx));
      if (fitContent) {
        panel.style.maxWidth = `${limit}px`;
        panel.style.width = 'max-content';
      }
      const width = fitContent ? panel.getBoundingClientRect().width : limit;
      // Measure wrapped text at the final width, including the first placement pass.
      panel.style.width = `${width}px`;
      const control = avoidField
        ? trigger.parentElement?.querySelector('label')?.control?.getBoundingClientRect()
        : undefined;
      const { top, maxHeight } = verticalPlacement(
        {
          top: point?.y ?? Math.min(rect.top, control?.top ?? rect.top),
          bottom: point?.y ?? Math.max(rect.bottom, control?.bottom ?? rect.bottom),
        },
        panel.scrollHeight,
        surfaceHeightPx,
        marginPx,
        gapPx,
      );
      const preferred =
        point?.x ?? (align === 'start' ? rect.left : rect.left + (rect.width - width) / 2);
      const left = Math.max(marginPx, Math.min(preferred, innerWidth - width - marginPx));
      setPosition((previous) => {
        if (
          previous.left === left &&
          previous.top === top &&
          previous.width === width &&
          previous.maxHeight === maxHeight &&
          previous.visibility === 'visible'
        ) {
          return previous;
        }
        return { left, top, width, maxHeight, visibility: 'visible' };
      });
    };
    return observeSurface(trigger, panel, place, () => detached.current());
  }, [
    open,
    anchor,
    surface,
    align,
    avoidField,
    preferredWidth,
    fitContent,
    surfaceHeightPx,
    marginPx,
    gapPx,
    point?.x,
    point?.y,
  ]);
  return position;
}
