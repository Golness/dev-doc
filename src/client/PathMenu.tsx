import * as React from 'react';
import { Button, Input } from './Controls';
import { ContextMenu } from './ContextMenu';
import { Icon } from './Icon';
import { Notification, type NotificationNotice } from './Notification';
import type { Translate } from './locale';
import css from './files.module.css';

export function PathMenu({
  listRef,
  workspace,
  actions,
  project,
  directory,
  loading,
  children,
  t,
}: React.PropsWithChildren<{
  actions?: (relative: string, folder: boolean, close: () => void) => React.ReactNode;
  listRef?: React.Ref<HTMLDivElement>;
  workspace: string;
  project: string;
  directory: string;
  loading: boolean;
  t: Translate;
}>) {
  const [menu, setMenu] = React.useState<{
    anchor: HTMLElement;
    x: number;
    y: number;
    path: string;
    relative: string;
    folder: boolean;
  } | null>(null);
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const [failedPath, setFailedPath] = React.useState<string>();
  const closeMenu = React.useCallback(() => setMenu(null), []);
  const generation = React.useRef(0);
  React.useEffect(() => {
    generation.current++;
    setMenu(null);
    setFailedPath(undefined);
    return () => {
      generation.current++;
    };
  }, [workspace, project, directory]);
  function dismiss() {
    setMenu(null);
    menu?.anchor.focus({ preventScroll: true });
  }
  async function copy(path = menu?.path) {
    if (!path) return;
    const current = generation.current;
    dismiss();
    if (!workspace) {
      setNotice(null);
      setFailedPath(path);
      return;
    }
    try {
      await navigator.clipboard.writeText(path);
      if (current !== generation.current) return;
      setFailedPath(undefined);
      setNotice({ tone: 'success', text: t('copiedPath') });
    } catch {
      if (current !== generation.current) return;
      setNotice(null);
      setFailedPath(path);
    }
  }
  return (
    <div
      ref={listRef}
      className={css.fileList}
      aria-busy={loading}
      onKeyDown={(event) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        if (
          !(event.target instanceof window.HTMLElement) ||
          !event.target.matches('[data-file-path],[data-folder-path]')
        )
          return;
        event.preventDefault();
        event.target.dispatchEvent(
          new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
      }}
      onContextMenu={(e) => {
        const anchor =
          e.target instanceof window.Element
            ? e.target.closest<HTMLElement>('[data-file-path],[data-folder-path],[data-menu-path]')
            : null;
        if (!anchor) return;
        const { filePath, folderPath, menuPath, folder } = anchor.dataset;
        const relative = filePath || folderPath || menuPath;
        if (!relative) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = anchor.getBoundingClientRect();
        const path = [workspace.replace(/[\\/]+$/, ''), project, directory, relative]
          .filter((part) => part !== '.')
          .join('/')
          .replaceAll('\\', '/');
        setMenu({
          anchor,
          relative,
          folder: !!folderPath || folder === 'true',
          x: e.clientX || rect.left,
          y: e.clientY || rect.bottom,
          path: workspace.includes('\\') ? path.replaceAll('/', '\\') : path,
        });
      }}
    >
      {children}
      {failedPath && (
        <div role="alert">
          <p>{t('copyFailed')}</p>
          <Input
            aria-label={t('copyPath')}
            value={failedPath}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button variant="ghost" onClick={() => setFailedPath(undefined)}>
            {t('close')}
          </Button>
        </div>
      )}
      {menu && (
        <ContextMenu anchor={menu.anchor} point={{ x: menu.x, y: menu.y }} onClose={closeMenu}>
          <Button role="menuitem" variant="ghost" onClick={() => void copy()}>
            <Icon kind="copy" size={16} />
            {t('copyPath')}
          </Button>
          <Button
            role="menuitem"
            variant="ghost"
            onClick={() => void copy(menu.relative.split('/').at(-1))}
          >
            {t('entryCopyName')}
          </Button>
          <Button role="menuitem" variant="ghost" onClick={() => void copy(menu.relative)}>
            {t('deskRelative')}
          </Button>
          {actions?.(menu.relative, menu.folder, dismiss)}
        </ContextMenu>
      )}
      <Notification notice={notice} onDismiss={setNotice} />
    </div>
  );
}
