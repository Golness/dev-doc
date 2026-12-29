import { useReadingPanel } from './ReadingPanels';
import { PaneDivider } from './PaneDivider';
import * as React from 'react';
import { Button } from './Controls';
import { Icon } from './Icon';
import { DefaultsContext } from './DefaultsContext';
import type { Translate } from './locale';
import css from './files.module.css';

export function FileSidebar({
  onCollapse,
  initialWidth,
  initialCollapsed,
  onDesktopChange,
  onWidthChange,
  selection,
  label,
  t,
  children,
}: {
  selection?: string;
  initialWidth?: number;
  initialCollapsed?: boolean;
  onDesktopChange?: (collapsed: boolean) => void;
  onWidthChange?: (width: number) => void;
  onCollapse?: () => void;
  label: string;
  t: Translate;
  children: React.ReactNode;
}) {
  const id = React.useId();
  const { editor: layout, documents } = React.useContext(DefaultsContext);
  const { treeInitialPx, treeMinimumPx, treeMaximumPx } = layout;
  const [customWidth, setTreeWidth] = React.useState<number | undefined>(initialWidth);
  const treeWidth = Math.min(treeMaximumPx, Math.max(treeMinimumPx, customWidth ?? treeInitialPx));
  const [desktopCollapsed, setDesktopCollapsed] = React.useState(
    initialCollapsed ?? documents.treeCollapsed,
  );
  const [drawerClosed, setDrawerClosed] = React.useState(!!selection);
  const [narrow, setNarrow] = React.useState(false);
  const aside = React.useRef<HTMLElement>(null);
  const toggle = React.useRef<HTMLButtonElement>(null);
  // CSS owns layout. The control needs the same breakpoint for focus, dismissal and aria-expanded.
  React.useLayoutEffect(() => {
    const pane = aside.current?.parentElement;
    if (!pane || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const mode =
        aside.current && getComputedStyle(aside.current).getPropertyValue('--tree-layout').trim();
      setNarrow(mode === 'drawer' || (!mode && entry.contentRect.width < 536));
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  React.useEffect(() => {
    if (selection) setDrawerClosed(true);
  }, [selection]);
  const collapsed = narrow ? drawerClosed : desktopCollapsed;
  useReadingPanel(narrow && !drawerClosed, () => setDrawerClosed(true));
  function setCollapsed(value: boolean) {
    if (narrow) setDrawerClosed(value);
    else {
      setDesktopCollapsed(value);
      onDesktopChange?.(value);
    }
  }
  return (
    <aside
      ref={aside}
      data-drawer={narrow}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          narrow &&
          !collapsed &&
          event.target instanceof window.Node &&
          event.currentTarget.contains(event.target)
        ) {
          event.stopPropagation();
          setDrawerClosed(true);
          toggle.current?.focus();
        }
      }}
      onClick={(event) => {
        if (
          narrow &&
          event.target instanceof window.Element &&
          event.target.closest('[data-file-path]')
        )
          setDrawerClosed(true);
      }}
      className={collapsed ? css.collapsed : css.sidebar}
      aria-label={label}
      style={{ '--tree-width': treeWidth + 'px' } as React.CSSProperties}
    >
      {!collapsed && (
        <PaneDivider
          className={css.treeDivider}
          min={treeMinimumPx}
          max={treeMaximumPx}
          step={layout.treeStepPx}
          width={treeWidth}
          onChange={(next) => {
            setTreeWidth(next);
            onWidthChange?.(next);
          }}
          controls={id + '-list'}
          label={t('resizeFiles')}
        />
      )}
      <Button
        ref={toggle}
        variant="edge"
        className={css.edgeToggle}
        aria-label={t(collapsed ? 'expandFiles' : 'collapseFiles')}
        aria-controls={`${id}-list`}
        aria-expanded={!collapsed}
        onClick={() => {
          if (!collapsed && !narrow) onCollapse?.();
          setCollapsed(!collapsed);
        }}
      >
        {<Icon kind={collapsed ? 'chevronRight' : 'chevronLeft'} />}
      </Button>
      <div className={css.sidebarContent} hidden={collapsed} id={`${id}-list`}>
        {children}
      </div>
    </aside>
  );
}
