import { observeSurface, verticalPlacement } from './surfaceEvents';

const EDGE_PX = 12;
const GAP_PX = 4;

/** Measure only after a native popover has entered the top layer. */
export function observeDropdown(
  anchor: HTMLElement,
  menu: HTMLElement,
  onDetached: () => void,
  {
    minWidth = 0,
    maxHeight = Infinity,
    edge = EDGE_PX,
  }: { minWidth?: number; maxHeight?: number; edge?: number } = {},
) {
  const place = () => {
    if (!anchor.isConnected) {
      onDetached();
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const width = Math.max(0, window.innerWidth - 2 * edge);
    const menuWidth = Math.min(Math.max(rect.width, minWidth), width);
    menu.style.setProperty('--select-width', menuWidth + 'px');
    // A searchable select scrolls its inner list independently of the search row.
    const list = menu.querySelector<HTMLElement>('[role="listbox"]');
    const hidden = list ? Math.max(0, list.scrollHeight - list.clientHeight) : 0;
    const { top, maxHeight: height } = verticalPlacement(
      rect,
      menu.scrollHeight + hidden,
      maxHeight,
      edge,
      GAP_PX,
    );
    const left = Math.max(edge, Math.min(rect.left, window.innerWidth - menuWidth - edge));
    menu.style.setProperty('--select-left', left + 'px');
    menu.style.setProperty('--select-top', top + 'px');
    menu.style.setProperty('--select-height', height + 'px');
  };
  return observeSurface(anchor, menu, place, onDetached);
}
