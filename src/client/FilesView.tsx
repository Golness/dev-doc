import { ReadingPanels } from './ReadingPanels';
import { useRunningDocuments } from './documentActivity';
import { FileIndexDialog } from './FileIndexDialog';
import { EntryDialog } from './EntryDialog';
import { protectedEntry, type EntryIntent } from './entryPolicy';
import { documentType } from './filePresentation';
import { literalMatches } from './literalSearch';
import { ReadStateGuide } from './ReadStateGuide';
import { Skeleton, StateGuide } from './StateGuide';
import { FileEntryActions } from './FileEntryActions';
import { FileFilters } from './FileFilters';
import { DefaultsContext } from './DefaultsContext';
import { DEFAULT_PROJECT_PATH } from '../shared/workspace';
import { fileFormat } from '../shared/fileFormats';
import { useDocumentSession } from './useDocumentSession';
import * as React from 'react';
import type { Api } from './api';
import { useFileSnapshots } from './useFileSnapshots';
import type { Translate } from './locale';
import { Button } from './Controls';

import { WorkspaceDocument } from './WorkspaceDocument';
import { TraceContinuation } from './TraceContinuation';
import { DocumentDrafts } from './drafts';
import type { FileViewMemory } from './fileMemory';
import { DocumentTabs } from './DocumentTabs';
import { TreeLabel, FileTree, tree, type FileTreeHandle } from './FileTree';
import { FileSidebar } from './FileSidebar';
import { Icon } from './Icon';
import { useTreeScroll } from './useTreeScroll';
import { PathMenu } from './PathMenu';
import { DiscardDialog } from './Modal';

import css from './files.module.css';

function fileExtension(path: string): string | undefined {
  const name = path.split('/').at(-1) ?? '';
  return name.match(/\.[^.]+$/)?.[0].toLowerCase();
}

/** One mounted directory owns list/read cancellation and all transient viewing state. */
export function FilesView({
  workspaceId,
  directory,
  api,
  t,
  onClose,
  onWrite,
  onPull,
  onOpenTrace,
  onConfigureOpenViking,
  onOpenDirectory,
  onDirtyChange,
  workspaceTitle,
  onSaved,
  projectPath = DEFAULT_PROJECT_PATH,
  workspacePath = '',
  drafts: providedDrafts,
  memory,
}: {
  workspaceId: string;
  directory: string;
  api: Api;
  t: Translate;
  onClose: () => void;
  onWrite?: () => void;
  onPull?: () => void;
  onOpenTrace?: (path: string) => void;
  onConfigureOpenViking?: () => void;
  onOpenDirectory?: (path?: string) => void;
  workspaceTitle?: string;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: () => void;
  projectPath?: string;
  workspacePath?: string;
  drafts?: DocumentDrafts;
  memory?: FileViewMemory;
}) {
  const managed = directory.startsWith('trace:');
  const [indexFile, setIndexFile] = React.useState('');
  const [entry, setEntry] = React.useState<EntryIntent>();

  const [positions] = React.useState(() => memory?.positions ?? new Map<string, number>());
  const [active, setActive] = React.useState(memory?.active ?? '');
  const [retained, setRetained] = React.useState(memory?.retained ?? []);
  const [detailed, setDetailed] = React.useState(memory?.detailed ?? false);
  const [folders] = React.useState(() => memory?.expanded ?? new Set<string>());
  function pin(path: string) {
    setRetained((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }
  function fileKey(path: string) {
    return JSON.stringify([workspaceId, workspacePath, projectPath, directory, path]);
  }
  function draftFor(path: string) {
    return drafts.get(fileKey(path));
  }

  const { editor, editorRef, updateEditor, drafts, documentKey, storedAt } = useDocumentSession({
    workspaceId,
    workspacePath,
    workspaceTitle,
    projectPath,
    directory,
    active,
    providedDrafts,
    feature: t('fileStatus'),
    onDirtyChange,
  });
  const [toolbar, setToolbar] = React.useState<HTMLDivElement | null>(null);
  const running = useRunningDocuments();
  const saving = editor?.busy ?? false;
  const dirty = !!editor && editor.text !== editor.saved;
  const [next, setNext] = React.useState<
    { kind: 'select'; path: string } | { kind: 'close'; path: string } | null
  >(null);
  function select(path: string) {
    if (editorRef.current?.busy) {
      return;
    }
    if (path === active) {
      return;
    }
    const current = editorRef.current;
    if (current && current.text !== current.saved && memory && path) pin(active);
    else if (current && current.text !== current.saved) {
      setNext({ kind: 'select', path });
      return;
    }
    if (!path) {
      const rest = retained.filter((name) => name !== active);
      setRetained(rest);
      path = rest.at(-1) ?? '';
    }
    updateEditor(null);
    setRead({ kind: path ? 'loading' : 'empty' });
    setActive(path);
  }

  const {
    read,
    reading,
    refreshError,
    edition,
    setRead,
    files,
    loading,
    error,
    refreshFiles,
    reload,
  } = useFileSnapshots({
    api,
    workspaceId,
    workspacePath,
    projectPath,
    directory,
    active,
    documentKey,
    editorRef,
    updateEditor,
    drafts,
    t,
    setRetained,
    saving,
  });

  const treeRef = React.useRef<FileTreeHandle>(null);
  const [query, setQuery] = React.useState(memory?.query ?? '');
  const [ext, setExt] = React.useState(memory?.ext ?? 'all');
  const [type, setType] = React.useState(memory?.type ?? 'all');
  const { documents } = React.useContext(DefaultsContext);
  const [sort, setSort] = React.useState(memory?.sort ?? documents.sort);
  React.useLayoutEffect(() => {
    if (memory)
      Object.assign(memory, {
        positions,
        active,
        query,
        ext,
        type,
        sort,
        detailed,
        expanded: folders,
        retained,
      });
    drafts.schedule();
  }, [memory, positions, active, query, ext, type, sort, detailed, folders, retained]);
  const [expanded, setExpanded] = React.useState(false);

  const filtered = files
    .filter((file) => {
      if (file.folder)
        return (
          ext === 'all' &&
          type === 'all' &&
          (!query || !!literalMatches(file.path, query).next().value)
        );
      const matchesQuery = !query || !!literalMatches(file.path, query).next().value;
      const matchesExtension = ext === 'all' || file.path.toLowerCase().endsWith(ext);
      const matchesType = type === 'all' || documentType(file.path) === type;
      return matchesQuery && matchesExtension && matchesType;
    })
    .sort((left, right) => {
      if (sort === 'name') {
        return left.path.localeCompare(right.path);
      }
      const difference = (left.modified ?? 0) - (right.modified ?? 0);
      return sort === 'newest' ? -difference : difference;
    });
  const nodes = tree(filtered);
  const affected = (path: string) =>
    protectedEntry(path) ||
    running(fileKey(path)) ||
    saving ||
    !!draftFor(path) ||
    files.some((item) => item.path.startsWith(path + '/'));
  const changeComplete = (from: string, to: string, folder: boolean) => {
    setEntry(undefined);
    setQuery('');
    setExt('all');
    setType('all');
    if (from) {
      setRetained((prev) => prev.flatMap((item) => (item !== from ? [item] : to ? [to] : [])));
      folders.delete(from);
      for (const mode of ['edit', 'preview']) {
        const old = JSON.stringify([from, mode]);
        const offset = positions.get(old);
        positions.delete(old);
        if (to && offset !== undefined) positions.set(JSON.stringify([to, mode]), offset);
      }
      if (active === from) {
        updateEditor(null);
        setActive(to || retained.filter((name) => name !== from).at(-1) || '');
      }
    }
    if (to) {
      const parts = to.split('/');
      for (let n = 1; n < parts.length; n++) folders.add(parts.slice(0, n).join('/'));
      if (folder) folders.add(to);
      else if (!from) select(to);
    }
    reload();
  };
  const extensions = [
    ...new Set(
      files
        .filter((file) => !file.folder)
        .map((file) => fileExtension(file.path))
        .filter((value): value is string => !!value),
    ),
  ].sort();
  const filtering = !!query || ext !== 'all' || type !== 'all';
  const listRef = useTreeScroll(filtering, loading && !files.length, memory);
  const discardKey = next?.kind === 'close' ? fileKey(next.path) : documentKey;
  const visibleFiles = active && !retained.includes(active) ? [...retained, active] : retained;
  const failure = read.kind === 'error' ? read.error : error;
  let emptyContent: React.ReactNode;
  const missing =
    active && !loading && !error && !files.some((item) => item.path === active && !item.folder);
  const detached = missing ? draftFor(active) : undefined;
  if (missing) {
    emptyContent = (
      <>
        <div className={css.matchBar} role="alert">
          <span>
            {active} · {t(detached ? 'entryDeleted' : 'entryRemoved')}
          </span>
          <Button size="sm" onClick={refreshFiles}>
            {t('refreshFiles')}
          </Button>
        </div>
        {detached && (
          <pre tabIndex={0} className={css.source} data-plain={fileFormat(active).plainText}>
            {detached.text}
          </pre>
        )}
      </>
    );
  } else if (failure) {
    emptyContent = <ReadStateGuide t={t} error={failure} onRetry={refreshFiles} />;
  } else if (read.kind === 'loading' || loading) {
    emptyContent = <ReadStateGuide t={t} />;
  } else if (!files.length) {
    emptyContent = (
      <StateGuide kind="select" title={t('noFilesTitle')} message={t('noFilesHelp')}>
        {onWrite && (
          <Button variant="primary" onClick={onWrite}>
            {t('startWriting')}
          </Button>
        )}
        {onPull && <Button onClick={onPull}>{t('pullCloud')}</Button>}
        {api.changeEntry && (
          <Button
            disabled={saving}
            onClick={() => setEntry({ kind: 'entryCreateFile', path: '', folder: false })}
          >
            <Icon kind="plus" size={16} />
            {t('entryCreateFile')}
          </Button>
        )}
      </StateGuide>
    );
  } else if (!filtered.length) {
    emptyContent = (
      <StateGuide kind="search" title={t('noMatchingFiles')}>
        <Button
          onClick={() => {
            setQuery('');
            setExt('all');
            setType('all');
          }}
        >
          {t('resetFileFilters')}
        </Button>
      </StateGuide>
    );
  } else {
    emptyContent = <StateGuide kind="select" title={t('chooseFileTitle')} />;
  }
  return (
    <div className={css.container} onScrollCapture={() => drafts.schedule()}>
      <ReadingPanels>
        <div className={css.viewer}>
          {indexFile && (
            <FileIndexDialog
              selection={{
                workspaceId,
                expectedProjectPath: projectPath,
                directory,
                path: indexFile,
              }}
              api={api}
              t={t}
              close={() => setIndexFile('')}
              onConfigure={onConfigureOpenViking}
            />
          )}
          {entry && (
            <EntryDialog
              intent={entry}
              api={api}
              t={t}
              workspaceId={workspaceId}
              directory={directory}
              project={projectPath}
              root={workspacePath}
              onCancel={() => setEntry(undefined)}
              onComplete={changeComplete}
              blocked={
                saving ||
                ((entry.kind === 'entryDelete' || entry.kind === 'entryRename') &&
                  affected(entry.path))
              }
            />
          )}
          <FileSidebar
            selection={active}
            initialWidth={memory?.width}
            initialCollapsed={memory?.collapsed}
            onDesktopChange={(value) => {
              if (memory) {
                memory.collapsed = value;
                drafts.schedule();
              }
            }}
            onWidthChange={(width) => {
              if (memory) {
                memory.width = width;
                drafts.schedule();
              }
            }}
            onCollapse={() => {
              treeRef.current?.collapseAll();
              setExpanded(false);
            }}
            label={t('files')}
            t={t}
          >
            <FileFilters
              t={t}
              query={query}
              setQuery={setQuery}
              ext={ext}
              setExt={setExt}
              type={type}
              setType={setType}
              sort={sort}
              setSort={setSort}
              extensions={extensions}
              initiallyOpen={documents.filtersOpen}
            >
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                tooltip={t(expanded ? 'standardsCollapse' : 'standardsExpand')}
                aria-label={t(expanded ? 'standardsCollapse' : 'standardsExpand')}
                onClick={() => {
                  if (expanded) {
                    treeRef.current?.collapseAll();
                    if (!filtering) folders.clear();
                  } else treeRef.current?.expandAll();
                  setExpanded(!expanded);
                }}
              >
                <Icon kind={expanded ? 'chevronLeft' : 'expand'} size={16} />
              </Button>
              {!managed && api.changeEntry && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    tooltip={t('entryCreateFile')}
                    aria-label={t('entryCreateFile')}
                    disabled={saving || loading}
                    onClick={() => setEntry({ kind: 'entryCreateFile', folder: false, path: '' })}
                  >
                    <Icon kind="plus" size={16} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    tooltip={t('entryCreateFolder')}
                    aria-label={t('entryCreateFolder')}
                    disabled={saving || loading}
                    onClick={() => setEntry({ kind: 'entryCreateFolder', folder: true, path: '' })}
                  >
                    <Icon kind="folder" size={16} />
                  </Button>
                </>
              )}
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                tooltip={t(detailed ? 'deskCompact' : 'deskDetails')}
                aria-label={t(detailed ? 'deskCompact' : 'deskDetails')}
                aria-pressed={detailed}
                onClick={() => setDetailed((value) => !value)}
              >
                <Icon kind="list" size={16} />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                tooltip={t('refreshFiles')}
                aria-label={t('refreshFiles')}
                disabled={saving || reading || loading || read.kind === 'loading'}
                onClick={refreshFiles}
              >
                <Icon kind="refresh" size={16} />
              </Button>
            </FileFilters>
            <PathMenu
              listRef={listRef}
              actions={(path, folder, close) => (
                <FileEntryActions
                  path={path}
                  folder={folder}
                  close={close}
                  t={t}
                  blocked={affected(path)}
                  protectedPath={protectedEntry(path)}
                  canManage={!managed && !!api.changeEntry}
                  canIndex={!managed && !draftFor(path) && !saving && !running(fileKey(path))}
                  onOpenDirectory={managed ? undefined : onOpenDirectory}
                  select={select}
                  pin={pin}
                  setEntry={setEntry}
                  setIndexFile={setIndexFile}
                />
              )}
              workspace={workspacePath}
              project={projectPath}
              directory={directory}
              loading={loading}
              t={t}
            >
              {loading && !files.length && <Skeleton layout="tree" label={t('loading')} />}
              {loading && !!files.length && (
                <p className={css.count} role="status">
                  {t('loading')}
                </p>
              )}
              {!loading && !error && filtered.length > 0 && (
                <p className={css.count} role="status">
                  {t('fileCount', { count: filtered.filter((file) => !file.folder).length })}
                </p>
              )}
              {error && read.kind === 'ready' && (
                <div className={css.listEmpty}>
                  <p role="alert">{error}</p>
                  <Button tone="business" size="sm" onClick={refreshFiles}>
                    {t('refresh')}
                  </Button>
                </div>
              )}
              {(!loading || files.length > 0) &&
                (!error || files.length > 0) &&
                (filtered.length ? (
                  <FileTree
                    menuLabel={t('entryMore')}
                    query={query}
                    onExpansion={() => drafts.schedule()}
                    treeRef={treeRef}
                    key={JSON.stringify([query, ext, type])}
                    expanded={filtering}
                    folders={folders}
                    onPin={pin}
                    detailed={detailed}
                    node={nodes}
                    active={active}
                    onSelect={select}
                    renderRow={(file) => (
                      <>
                        {' '}
                        <span className={css.fileInfo}>
                          <TreeLabel path={file.path} query={query} />
                          {detailed && (
                            <small>
                              {file.modified === null
                                ? '—'
                                : new Date(file.modified).toLocaleString()}
                            </small>
                          )}
                        </span>
                        {draftFor(file.path) && (
                          <span aria-label={t('statusUnsaved')} className={css.dirty}>
                            ●
                          </span>
                        )}
                        {detailed && <span className={css.type}>{t(documentType(file.path))}</span>}
                      </>
                    )}
                  />
                ) : (
                  !!active && (
                    <div className={css.listEmpty}>
                      <p>{t('noMatchingFiles')}</p>
                    </div>
                  )
                ))}
            </PathMenu>
          </FileSidebar>
          <section className={css.document} aria-label={t('filePreview')}>
            <header className={css.documentHeader}>
              {active && visibleFiles.length > 1 ? (
                <DocumentTabs
                  active={active}
                  visibleFiles={visibleFiles}
                  draftFor={(path) => !!draftFor(path)}
                  saving={saving}
                  select={select}
                  close={(path) => {
                    if (path === active) select('');
                    else if (draftFor(path)) setNext({ kind: 'close', path });
                    else setRetained((prev) => prev.filter((name) => name !== path));
                  }}
                  t={t}
                />
              ) : active ? (
                <nav className={css.breadcrumb} aria-label={t('breadcrumb')}>
                  <Button variant="ghost" size="sm" onClick={() => select('')}>
                    <Icon kind="back" />
                    {t('back')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={dirty}
                    onClick={onClose}
                    tooltip={workspaceTitle}
                  >
                    {t('workspace')}
                  </Button>
                  <span aria-hidden="true">/</span>
                  <Button variant="ghost" size="sm" tooltip={directory} onClick={() => select('')}>
                    <span>{directory.split('/').at(-1)}</span>
                  </Button>
                  <span aria-hidden="true">/</span>
                  <strong data-devdoc-tip={active} aria-current="page">
                    {active}
                  </strong>
                </nav>
              ) : (
                <strong>{t('files')}</strong>
              )}
              <div className={css.headerActions}>
                <div
                  ref={setToolbar}
                  className={css.documentActions}
                  role="group"
                  aria-label={t('fileDisplay')}
                />
                <Button size="sm" onClick={() => (active ? select('') : onClose())}>
                  {t('close')}
                </Button>
              </div>
            </header>
            {managed && active === 'diagnosis.md' && read.kind === 'ready' && onOpenTrace && (
              <TraceContinuation
                {...{ workspaceId, projectPath, directory, t, api }}
                onOpen={onOpenTrace}
              />
            )}
            {!missing && refreshError && read.kind === 'ready' && (
              <div className={css.documentNote} role="alert">
                {refreshError}{' '}
                <Button size="sm" disabled={saving || loading || reading} onClick={refreshFiles}>
                  {t('taskRetry')}
                </Button>
              </div>
            )}
            {!missing && read.kind === 'ready' && active && editor ? (
              <WorkspaceDocument
                readOnly={managed}
                conflict={
                  editor.saved !== read.text || editor.exists === false
                    ? { text: read.text, exists: true }
                    : undefined
                }
                onDisk={(text) => setRead({ kind: 'ready', text })}
                storedAt={storedAt}
                workspacePath={workspacePath}
                onOpenDirectory={onOpenDirectory}
                key={JSON.stringify([active, edition])}
                positions={positions}
                path={active}
                t={t}
                toolbar={toolbar}
                state={editor}
                onStateChange={(value) => {
                  if (value.text !== value.saved) pin(active);
                  updateEditor(value);
                }}
                onConfigureOpenViking={onConfigureOpenViking}
                projectPath={projectPath}
                workspaceId={workspaceId}
                directory={directory}
                api={api}
                onSaved={(text) => {
                  setRead({ kind: 'ready', text });
                  onSaved?.();
                }}
              />
            ) : (
              emptyContent
            )}
          </section>
          {next && (
            <DiscardDialog
              t={t}
              blockedReason={
                running(discardKey) ? t('writingLocked') : saving ? t('entryProtected') : undefined
              }
              message={(next.kind === 'close' ? next.path : active) + ' · ' + t('discardHint')}
              onCancel={() => setNext(null)}
              onDiscard={() => {
                if (running(discardKey) || editorRef.current?.busy) return;
                drafts.discard(discardKey);
                if (next.kind === 'close') {
                  setRetained((prev) => prev.filter((item) => item !== next.path));
                  setNext(null);
                  return;
                }
                updateEditor(null);
                {
                  setRetained((prev) => prev.filter((name) => name !== active));
                  const path = next.path || retained.filter((item) => item !== active).at(-1) || '';
                  setActive(path);
                  setRead({ kind: path ? 'loading' : 'empty' });
                }
                setNext(null);
              }}
            />
          )}
        </div>
      </ReadingPanels>
    </div>
  );
}
