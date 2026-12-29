import { Skeleton } from './StateGuide';
import { TreeToolbar } from './TreeToolbar';
import { ReadingPanels } from './ReadingPanels';
import { countMatches, literalMatches } from './literalSearch';
import type { OutlineState } from './DocumentOutline';
import { resolveLink, type StandardsLocation } from './standardsLinks';
import { ContextMenu } from './ContextMenu';
import { Notification, type NotificationNotice } from './Notification';
import { projectText } from './markdownText';
import { TextMatches } from './TextMatches';
import { ReadStateGuide } from './ReadStateGuide';
import * as React from 'react';
import { AppError } from '../shared/errors';
import { ovErrors } from '../shared/errors/ov';
import type { StandardsSnapshot } from '../shared/openviking';
import { Button } from './Controls';
import { SearchField } from './SearchField';
import { useTreeScroll } from './useTreeScroll';
import { usePreviewTheme } from './usePreviewTheme';
import { errorText } from './errors';
import { TreeLabel, FileTree, tree, type FileTreeHandle } from './FileTree';
import { FileSidebar } from './FileSidebar';
import { Icon } from './Icon';
import type { Translate } from './locale';
import { MarkdownEditor } from './MarkdownEditor';
import { OpenVikingContext } from './OpenVikingContext';
import { openVikingApi } from './openvikingApi';
import css from './files.module.css';

function loadError(error: unknown, t: Translate) {
  if (error instanceof AppError) {
    switch (error.code) {
      case ovErrors.sourceUnavailable:
        return t('standardsMissing');
      case ovErrors.conflict:
      case ovErrors.targetChanged:
        return t('standardsChanged');
      case ovErrors.notReady:
        return t('standardsUpdating');
      case ovErrors.invalidResponse:
        return t('standardsInvalid');
    }
  }
  return errorText(error, t);
}

export function StandardsView({
  t,
  onClose,
  initial,
  onSettings,
}: {
  t: Translate;
  onClose: () => void;
  initial?: StandardsLocation;
  onSettings?: () => void;
}) {
  const read = React.useContext(OpenVikingContext).standards ?? openVikingApi.standards;
  const [snapshot, setSnapshot] = React.useState<StandardsSnapshot>();
  const [edition, setEdition] = React.useState(0);
  const [failure, setFailure] = React.useState('');
  const [refresh, setRefresh] = React.useState(0);
  const treeRef = React.useRef<FileTreeHandle>(null);
  const [query, setQuery] = React.useState('');
  const [expanded, setExpanded] = React.useState(false);
  const [raw, setRaw] = React.useState(false);
  const [content, setContent] = React.useState<HTMLElement | null>(null);
  const [index, setIndex] = React.useState(0);
  const [readAt, setReadAt] = React.useState('');
  const [memory] = React.useState(
    () =>
      new WeakMap<
        StandardsLocation,
        {
          raw: boolean;
          scroll: number;
          index: number;
          query: string;
          expanded: boolean;
          folders: Set<string>;
          detailed: boolean;
        }
      >(),
  );
  const [outlines] = React.useState(() => new WeakMap<StandardsLocation, OutlineState>());
  const [jumps] = React.useState(() => new WeakMap<StandardsLocation, number>());
  const [folders] = React.useState(() => new Set<string>());
  const [forward, setForward] = React.useState<StandardsLocation[]>([]);
  const [history, setHistory] = React.useState<StandardsLocation[]>([]);
  const [clause, setClause] = React.useState<{
    anchor: HTMLElement;
    id: string;
    link: string;
    x: number;
    y: number;
  }>();
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const closeClause = React.useCallback(() => setClause(undefined), []);
  async function copyClause(value: string) {
    closeClause();
    try {
      await navigator.clipboard.writeText(value);
      setNotice({ tone: 'success', text: t('deskCopied') });
    } catch {
      setNotice({ tone: 'info', text: t('copyFailed') });
    }
  }
  function showClause(event: React.MouseEvent) {
    if (raw || !active || !(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLElement>('h1,h2,h3,h4,h5,h6');
    const id = anchor?.textContent?.trim().match(/^[a-z][\w-]*-\d+(?=\s|$)/i)?.[0];
    if (!anchor || !id) return;
    event.preventDefault();
    const rect = anchor.getBoundingClientRect();
    setClause({
      anchor,
      id,
      link: active.path + '#' + id.toLowerCase(),
      x: event.clientX || rect.left,
      y: event.clientY || rect.bottom,
    });
  }
  const [linkError, setLinkError] = React.useState(false);
  const reveal = React.useRef(!!initial);
  const { root, dark } = usePreviewTheme();
  const location = history.at(-1);
  const outline = React.useMemo(() => {
    if (!location) return;
    const state = outlines.get(location) ?? {};
    outlines.set(location, state);
    return state;
  }, [location, outlines]);
  const active = snapshot?.files.find((file) => file.path === location?.path);
  const search = query.trim();
  const [reading, setReading] = React.useState(true);
  const [missing, setMissing] = React.useState(false);
  const retained = React.useRef<string | undefined>(undefined);
  retained.current = active?.path;
  const replaceMissing = React.useRef(false);
  const loading = reading && !snapshot;
  const listRef = useTreeScroll(!!search, loading);
  const [detailed, setDetailed] = React.useState(false);
  React.useEffect(() => {
    const controller = new AbortController();
    setReading(true);
    const replace = replaceMissing.current;
    void read(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        if (!value.files.length) {
          setFailure(t('standardsEmpty'));
          return;
        }
        const exists = (item: StandardsLocation) =>
          value.files.some((file) => file.path === item.path);
        if (
          !replace &&
          retained.current &&
          !value.files.some((file) => file.path === retained.current)
        ) {
          setMissing(true);
          setFailure(t('standardsFileGone'));
          return;
        }
        setLinkError(!retained.current && !!initial && !exists(initial));
        setForward((previous) => previous.filter(exists));
        setMissing(false);
        setFailure('');
        setReadAt(new Date().toLocaleTimeString());
        setSnapshot(value);
        setEdition((v) => v + 1);
        setHistory((previous) => {
          const target = previous.at(-1) ?? initial;
          const path = target?.path;
          const file =
            value.files.find((item) => item.path === path) ??
            value.files.find((item) => item.path === 'README.md') ??
            value.files[0];
          if (!file) return [];
          if (previous.length && target?.path === file.path) return previous.filter(exists);
          return [target?.path === file.path ? target : { path: file.path }];
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setFailure(loadError(error, t));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          replaceMissing.current = false;
          setReading(false);
        }
      });
    return () => controller.abort();
  }, [read, refresh, t, initial]);

  const searchIndex = React.useMemo(
    () => new Map(snapshot?.files.map((file) => [file.path, projectText(file.text, false).text])),
    [snapshot],
  );
  const counts = React.useMemo(
    () =>
      new Map(
        [...searchIndex].map(([path, text]) => [path, search ? countMatches(text, search) : 0]),
      ),
    [searchIndex, search],
  );
  const files =
    snapshot?.files.filter(
      (file) => !search || literalMatches(file.path, search).next().value || counts.get(file.path),
    ) ?? [];
  React.useEffect(() => {
    if (!location || !reveal.current) return;
    reveal.current = false;
    treeRef.current?.revealActive();
  }, [location]);

  function remember() {
    if (!location || !content) return;
    memory.set(location, {
      raw,
      query,
      expanded,
      folders: new Set(folders),
      detailed,
      index,
      scroll: (raw ? content : content.parentElement)?.scrollTop ?? 0,
    });
  }
  function traverse(direction: number) {
    const next = direction < 0 ? history.at(-2) : forward.at(-1);
    if (!next || !location) return;
    setLinkError(false);
    remember();
    const saved = memory.get(next);
    setQuery(saved?.query ?? next.search ?? '');
    setExpanded(saved?.expanded ?? !!next.search);
    if (saved) {
      folders.clear();
      for (const path of saved.folders) folders.add(path);
      setDetailed(saved.detailed);
    }
    setRaw(memory.get(next)?.raw ?? false);
    setIndex(memory.get(next)?.index ?? 0);
    setContent(null);
    reveal.current = true;
    if (direction < 0) {
      setForward((items) => [...items, location]);
      setHistory((items) => items.slice(0, -1));
    } else {
      setForward((items) => items.slice(0, -1));
      setHistory((items) => [...items, next]);
    }
  }
  function visit(next: StandardsLocation) {
    remember();
    setIndex(0);
    setContent(null);
    setForward([]);
    setLinkError(false);
    setRaw(false);
    setHistory((previous) => [...previous.slice(-49), next]);
  }
  function follow(href: string) {
    const next = active && resolveLink(active.path, href);
    if (!next || !snapshot?.files.some((file) => file.path === next.path)) {
      setLinkError(true);
      return;
    }
    reveal.current = true;
    setExpanded(false);
    setQuery('');
    visit(next);
  }
  function locate(element: HTMLElement) {
    setContent(element);
    for (const heading of element.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
      if (!/^[a-z][\w-]*-\d+(?=\s|$)/i.test(heading.textContent?.trim() ?? '')) continue;
      heading.tabIndex = 0;
      heading.setAttribute('aria-haspopup', 'menu');
      heading.dataset.devdocTip = t('stdCopyId') + ' · ' + t('stdCopyLink') + ' (Shift+F10)';
    }
    const position = location && memory.get(location);
    if (position && !position.raw && element.parentElement) {
      element.parentElement.scrollTop = position.scroll;
      return;
    }
    const jump = location && jumps.get(location);
    if (jump !== undefined) {
      element
        .querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')
        [jump]?.scrollIntoView({ block: 'start' });
      return;
    }
    const anchor = location?.anchor?.toLowerCase();
    const term = anchor || location?.search?.toLowerCase();
    if (!term) return;
    const headings = Array.from(element.querySelectorAll('h1,h2,h3,h4,h5,h6'));
    const target =
      headings.find((node) => node.textContent?.toLowerCase().split(/\s/)[0] === term) ??
      (!anchor &&
        Array.from(element.querySelectorAll('h1,h2,h3,h4,h5,h6,p,td,code')).find((node) =>
          node.textContent?.toLowerCase().includes(term),
        ));
    if (target) target.scrollIntoView({ block: 'start' });
    else if (anchor) setLinkError(true);
  }
  const rawReady = React.useCallback(
    (element: HTMLPreElement | null) => {
      if (!element) return;
      setContent(element);
      if (location) element.scrollTop = memory.get(location)?.scroll ?? 0;
    },
    [location, edition],
  );
  return (
    <div
      className={css.container}
      onKeyDown={(event) => {
        if (event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
          event.preventDefault();
          traverse(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
    >
      <Notification notice={notice} onDismiss={setNotice} />
      {clause && (
        <ContextMenu
          anchor={clause.anchor}
          point={{ x: clause.x, y: clause.y }}
          onClose={closeClause}
        >
          <Button role="menuitem" variant="ghost" onClick={() => void copyClause(clause.id)}>
            {t('stdCopyId')}
          </Button>
          <Button role="menuitem" variant="ghost" onClick={() => void copyClause(clause.link)}>
            {t('stdCopyLink')}
          </Button>
        </ContextMenu>
      )}
      <ReadingPanels>
        <div className={css.viewer}>
          <FileSidebar
            selection={active?.path}
            t={t}
            label={t('standards')}
            onCollapse={() => {
              treeRef.current?.collapseAll();
              setExpanded(false);
            }}
          >
            <div className={css.filters}>
              <TreeToolbar title={t('libraryHeading')}>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  tooltip={t(expanded ? 'standardsCollapse' : 'standardsExpand')}
                  aria-label={t(expanded ? 'standardsCollapse' : 'standardsExpand')}
                  disabled={!snapshot}
                  onClick={() => {
                    if (expanded && !search) folders.clear();
                    setExpanded(!expanded);
                  }}
                >
                  <Icon kind={expanded ? 'chevronLeft' : 'expand'} size={16} />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  tooltip={t(detailed ? 'deskCompact' : 'deskDetails')}
                  aria-label={t(detailed ? 'deskCompact' : 'deskDetails')}
                  aria-pressed={detailed}
                  onClick={() => setDetailed(!detailed)}
                >
                  <Icon kind="list" size={16} />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  tooltip={t('standardsRefresh')}
                  aria-label={t('standardsRefresh')}
                  disabled={reading}
                  onClick={() => {
                    remember();
                    setRefresh((value) => value + 1);
                  }}
                >
                  <Icon kind="refresh" size={16} />
                </Button>
              </TreeToolbar>
              <SearchField
                value={query}
                label={t('standardsSearch')}
                clearLabel={t('clearFilters')}
                onChange={(value) => {
                  setIndex(0);
                  setQuery(value);
                  setExpanded(!!value.trim());
                }}
              />
            </div>
            <div ref={listRef} className={css.fileList}>
              {loading && <Skeleton layout="tree" label={t('loading')} />}
              {snapshot && (
                <p className={css.count} role="status" data-devdoc-tip={snapshot.revision}>
                  OpenViking · {t('readOnly')} · {t('fileCount', { count: files.length })}{' '}
                  {search &&
                    ' · ' +
                      t('matchTotal', {
                        count: files.reduce((sum, item) => sum + (counts.get(item.path) ?? 0), 0),
                      })}
                  <br />
                  <span
                    className={css.libraryState}
                    data-state={reading ? 'reading' : failure ? 'stale' : 'ready'}
                  >
                    {reading ? t('refreshingStandards') : failure ? t('standardsStale') : readAt}
                  </span>{' '}
                  · {snapshot.revision.slice(0, 10)}
                </p>
              )}
              {snapshot && !files.length && <p className={css.listEmpty}>{t('noMatchingFiles')}</p>}
              <FileTree
                treeRef={treeRef}
                query={search}
                folders={search ? undefined : folders}
                key={String(expanded) + search}
                node={tree(files)}
                expanded={expanded}
                detailed={detailed}
                active={active?.path ?? ''}
                onSelect={(path) => visit({ path, search })}
                renderRow={(file) => (
                  <span className={css.fileInfo}>
                    <TreeLabel path={file.path} query={search} />
                    {detailed && file.path.includes('/') && <small>{file.path}</small>}
                    {search && files.length > 1 && (
                      <small>{t('matchTotal', { count: counts.get(file.path) ?? 0 })}</small>
                    )}
                  </span>
                )}
              />
            </div>
          </FileSidebar>
          <section className={css.document} aria-label={t('filePreview')}>
            <header className={css.documentHeader + ' ' + css.standardsHeader}>
              <nav className={css.breadcrumb} aria-label={t('breadcrumb')}>
                {history.length > 1 && (
                  <Button variant="ghost" size="sm" onClick={() => traverse(-1)}>
                    <Icon kind="back" />
                    {t('back')}
                  </Button>
                )}
                {forward.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label={t('deskNext')}
                    onClick={() => traverse(1)}
                  >
                    <Icon kind="chevronRight" />
                  </Button>
                )}
                <strong data-devdoc-tip={active?.path} aria-current="page">
                  {active?.path ?? t('standards')}
                </strong>
              </nav>
              <div className={css.headerActions}>
                {active && (
                  <>
                    <div className={css.sortButtons} role="group" aria-label={t('fileDisplay')}>
                      <Button
                        size="sm"
                        variant="ghost"
                        shape="segment"
                        aria-pressed={!raw}
                        onClick={() => {
                          remember();
                          setRaw(false);
                        }}
                      >
                        {t('preview')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        shape="segment"
                        aria-pressed={raw}
                        onClick={() => {
                          remember();
                          setRaw(true);
                        }}
                      >
                        {t('standardsRaw')}
                      </Button>
                    </div>
                  </>
                )}
                <Button size="sm" onClick={onClose}>
                  {t(initial ? 'rulesBack' : 'close')}
                </Button>
              </div>
            </header>
            <div
              ref={root}
              className={css.preview}
              aria-busy={reading}
              onContextMenu={showClause}
              onKeyDown={(e) => {
                if (
                  (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) &&
                  e.target instanceof HTMLElement &&
                  e.target.matches('h1,h2,h3,h4,h5,h6')
                ) {
                  e.preventDefault();
                  e.target.dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
                  );
                }
              }}
            >
              {failure && onSettings && (
                <div className={css.matchBar}>
                  <Button size="sm" onClick={onSettings}>
                    {t('settings')}
                  </Button>
                </div>
              )}
              {search && active && (
                <TextMatches
                  source={raw ? active.text : undefined}
                  root={content}
                  t={t}
                  term={search}
                  index={index}
                  select={setIndex}
                />
              )}
              {failure && active && (
                <p role="alert" className={css.editorFeedback}>
                  {failure}
                  {missing && (
                    <Button
                      size="sm"
                      disabled={reading}
                      onClick={() => {
                        replaceMissing.current = true;
                        setRefresh((v) => v + 1);
                      }}
                    >
                      {t('standardsLatest')}
                    </Button>
                  )}
                </p>
              )}
              {linkError && (
                <p className={css.count} role="alert">
                  {t('standardsLink')}
                </p>
              )}
              {active ? (
                raw ? (
                  <pre ref={rawReady} key={active.path} className={css.source}>
                    <code>{active.text}</code>
                  </pre>
                ) : (
                  <MarkdownEditor
                    markClauses
                    outline={outline}
                    onHeading={(position) => {
                      const next = { path: active.path };
                      jumps.set(next, position);
                      outlines.set(next, { ...outline, sections: new Set(outline?.sections) });
                      visit(next);
                    }}
                    key={JSON.stringify([location, history.length, edition])}
                    editable={false}
                    text={active.text.replace(/^<a id="[\w-]+"><\/a>[ \t]*$/gm, '')}
                    onLink={follow}
                    onReady={locate}
                    dark={dark}
                    t={t}
                  />
                )
              ) : failure ? (
                <ReadStateGuide
                  t={t}
                  error={failure}
                  onRetry={() => setRefresh((value) => value + 1)}
                />
              ) : (
                <ReadStateGuide t={t} />
              )}
            </div>
          </section>
        </div>
      </ReadingPanels>
    </div>
  );
}
