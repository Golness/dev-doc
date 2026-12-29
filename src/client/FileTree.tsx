import { fileSymbol } from './filePresentation';
import { literalMatches } from './literalSearch';
import * as React from 'react';
import { Icon } from './Icon';
import { Button, DisclosureSummary } from './Controls';
import css from './files.module.css';

interface Tree<T> {
  folders: Map<string, Tree<T>>;
  files: T[];
}
export function tree<T extends { path: string; folder?: boolean }>(files: T[]): Tree<T> {
  const root: Tree<T> = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    for (const part of file.folder ? parts : parts.slice(0, -1)) {
      let folder = node.folders.get(part);
      if (!folder) {
        folder = { folders: new Map(), files: [] };
        node.folders.set(part, folder);
      }
      node = folder;
    }
    if (!file.folder) node.files.push(file);
  }
  return root;
}

export interface FileTreeHandle {
  expandAll: () => void;
  collapseAll: () => void;
  revealActive: () => void;
}

export function FileTree<T extends { path: string }>({
  treeRef,
  query = '',
  menuLabel,
  onExpansion,
  node,
  active,
  onSelect,
  renderRow,
  expanded = false,
  folders,
  prefix = '',
  onPin,
  detailed,
}: {
  menuLabel?: string;
  query?: string;
  onExpansion?: () => void;
  treeRef?: React.Ref<FileTreeHandle>;
  node: Tree<T>;
  active: string;
  onSelect: (path: string) => void;
  renderRow: (file: T) => React.ReactNode;
  expanded?: boolean;
  folders?: Set<string>;
  prefix?: string;
  detailed?: boolean;
  onPin?: (path: string) => void;
}) {
  const root = React.useRef<HTMLUListElement>(null);
  React.useImperativeHandle(
    treeRef,
    () => ({
      expandAll() {
        for (const branch of root.current?.querySelectorAll('details') ?? []) branch.open = true;
      },
      collapseAll() {
        if (root.current) collapseFolders(root.current);
      },
      revealActive() {
        const selected = root.current?.querySelector('[data-file-path][aria-pressed="true"]');
        if (!selected) return;
        for (
          let parent = selected.parentElement;
          parent && parent !== root.current;
          parent = parent.parentElement
        ) {
          if (parent instanceof window.HTMLDetailsElement) parent.open = true;
        }
        selected.scrollIntoView?.({ block: 'nearest' });
      },
    }),
    [],
  );
  return (
    <ul ref={root} className={css.tree} onKeyDown={prefix ? undefined : moveThroughTree}>
      {[...node.folders].map(([name, folder]) => (
        <li key={`folder:${name}`}>
          <details
            open={expanded || folders?.has(prefix + name)}
            onToggle={(event) => {
              const branch = event.currentTarget;
              if (branch !== event.target) return;
              const key = prefix + name;
              if (!expanded && folders) {
                if (branch.open) folders.add(key);
                else
                  for (const item of folders)
                    if (item === key || item.startsWith(key + '/')) folders.delete(item);
              }
              if (!branch.open) collapseFolders(branch);
              onExpansion?.();
            }}
          >
            <DisclosureSummary data-devdoc-tip={name} data-folder-path={prefix + name}>
              <Icon kind="folder" size={16} />
              <span>{query ? <TreeLabel path={name} query={query} /> : name}</span>
            </DisclosureSummary>
            <FileTree
              menuLabel={menuLabel}
              query={query}
              onExpansion={onExpansion}
              node={folder}
              active={active}
              onSelect={onSelect}
              renderRow={renderRow}
              expanded={expanded}
              folders={folders}
              prefix={prefix + name + '/'}
              detailed={detailed}
              onPin={onPin}
            />
          </details>
          {menuLabel && <TreeMenu label={menuLabel} path={prefix + name} folder />}
        </li>
      ))}
      {node.files.map((file) => {
        const symbol = fileSymbol(file.path);
        return (
          <li key={file.path}>
            <Button
              variant="ghost"
              shape={detailed ? 'row' : 'compact'}
              onDoubleClick={() => onPin?.(file.path)}
              className={css.fileRow}
              aria-pressed={file.path === active}
              data-file-path={file.path}
              tooltip={file.path}
              onClick={() => onSelect(file.path)}
            >
              <span
                className={css.fileIcon}
                data-kind={symbol}
                data-format={file.path.split('.').at(-1)?.toLowerCase()}
              >
                <Icon kind={symbol} size={16} />
              </span>
              {renderRow(file)}
            </Button>
            {menuLabel && <TreeMenu label={menuLabel} path={file.path} />}
          </li>
        );
      })}
    </ul>
  );
}

function collapseFolders(root: HTMLElement) {
  for (const folder of root.querySelectorAll<HTMLDetailsElement>('details[open]')) {
    folder.open = false;
  }
}

export function TreeLabel({ path, query }: { path: string; query: string }) {
  const file = path.split('/').at(-1) ?? path;
  const [start, end] = literalMatches(file, query).next().value ?? [-1, -1];
  const dot = file.lastIndexOf('.');
  if (start >= 0)
    return (
      <strong>
        {file.slice(0, start)}
        <mark>{file.slice(start, end)}</mark>
        {file.slice(end)}
      </strong>
    );
  return dot > 0 ? (
    <strong className={css.filename}>
      <span>{file.slice(0, dot)}</span>
      {file.slice(dot)}
    </strong>
  ) : (
    <strong>{file}</strong>
  );
}

function TreeMenu({ label, path, folder }: { label: string; path: string; folder?: boolean }) {
  return (
    <Button
      size="sm"
      iconOnly
      variant="ghost"
      aria-label={label + ' ' + path}
      className={css.more}
      data-menu-path={path}
      data-folder={!!folder}
      aria-haspopup="menu"
      onClick={(event) => {
        const anchor = event.currentTarget;
        anchor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      }}
    >
      •••
    </Button>
  );
}

function moveThroughTree(event: React.KeyboardEvent<HTMLUListElement>) {
  const item = event.target;
  if (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.nativeEvent.isComposing ||
    !(item instanceof window.HTMLElement) ||
    !item.matches('[data-folder-path],[data-file-path]')
  )
    return;
  const key = event.key;
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
  event.preventDefault();
  const branch = item.closest('details');
  if (key === 'ArrowLeft') {
    if (item.tagName === 'SUMMARY' && branch?.open) branch.open = false;
    else
      (item.tagName === 'SUMMARY' ? branch?.parentElement?.closest('details') : branch)
        ?.querySelector('summary')
        ?.focus();
    return;
  }
  if (key === 'ArrowRight') {
    if (item.tagName === 'SUMMARY' && branch) {
      if (!branch.open) branch.open = true;
      else
        branch
          .querySelector<HTMLElement>(':scope > ul [data-file-path],:scope > ul [data-folder-path]')
          ?.focus();
    }
    return;
  }
  const visible = [
    ...event.currentTarget.querySelectorAll<HTMLElement>('[data-folder-path],[data-file-path]'),
  ].filter((node) => !node.parentElement?.closest('details:not([open]) > ul'));
  const index =
    key === 'Home'
      ? 0
      : key === 'End'
        ? visible.length - 1
        : visible.indexOf(item) + (key === 'ArrowDown' ? 1 : -1);
  visible[index]?.focus();
}
