import * as React from 'react';

export function surfaceTop(margin: number) {
  const frame =
    parseFloat(
      window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-overlay-top'),
    ) || 0;
  return Math.max(margin, frame);
}

/** Prefer the full surface below the anchor. Clip only on the roomier side if neither fits. */
export function verticalPlacement(
  anchor: Pick<DOMRect, 'top' | 'bottom'>,
  contentHeight: number,
  heightLimit: number,
  edge: number,
  gap: number,
) {
  const inset = surfaceTop(edge);
  const end = window.innerHeight - edge;
  const start = Math.max(inset, anchor.bottom + gap);
  const ceiling = Math.min(end, anchor.top - gap);
  const below = Math.max(0, end - start);
  const above = Math.max(0, ceiling - inset);
  const desired = Math.min(contentHeight, heightLimit);
  if (below >= desired || below >= above) {
    return { top: start, maxHeight: Math.min(heightLimit, below) };
  }
  return { top: Math.max(inset, ceiling - desired), maxHeight: Math.min(heightLimit, above) };
}

/** A surface can be portalled outside its trigger. Neither is an outside interaction. */
export function useOutsideDismiss(
  open: boolean,
  surface: React.RefObject<HTMLElement | null>,
  onDismiss: () => void,
  trigger?: React.RefObject<HTMLElement | null>,
) {
  const dismiss = React.useRef(onDismiss);
  dismiss.current = onDismiss;
  React.useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      const target = event.target;
      if (
        target instanceof window.Node &&
        !surface.current?.contains(target) &&
        !ownsPortal(surface.current, target) &&
        !trigger?.current?.contains(target)
      )
        dismiss.current();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
    };
  }, [open, surface, trigger]);
}

export function observeSurface(
  trigger: HTMLElement,
  panel: HTMLElement,
  place: () => void,
  onDetached: () => void,
) {
  place();
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  window.visualViewport?.addEventListener('resize', place);
  window.visualViewport?.addEventListener('scroll', place);
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
  observer?.observe(trigger);
  observer?.observe(panel);
  if (trigger.parentElement) {
    observer?.observe(trigger.parentElement);
  }
  const mutation = new window.MutationObserver(() => {
    if (!trigger.isConnected) onDetached();
  });
  mutation.observe(document.body, { childList: true, subtree: true });
  return () => {
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    window.visualViewport?.removeEventListener('resize', place);
    window.visualViewport?.removeEventListener('scroll', place);
    observer?.disconnect();
    mutation.disconnect();
  };
}

// A nested listbox is portalled to the dialog/body, outside its parent surface.
function ownsPortal(surface: HTMLElement | null, target: Node) {
  if (!surface || !(target instanceof window.Element)) return false;
  const owner = target.closest('[data-list-owner]')?.getAttribute('data-list-owner');
  return !!owner && surface.contains(document.getElementById(owner));
}
