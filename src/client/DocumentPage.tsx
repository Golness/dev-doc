import * as React from 'react';
import type { Api } from './api';
import type { DocumentDrafts } from './drafts';
import type { Translate } from './locale';
import type { WorkspaceDocument } from './WorkspaceDocument';
import { ReadStateGuide } from './ReadStateGuide';
import { useDocumentSession } from './useDocumentSession';
import { errorText } from './errors';
import css from './files.module.css';

export interface DocumentPageProps {
  positions?: Map<string, number>;
  workspaceId: string;
  workspacePath: string;
  workspaceTitle: string;
  projectPath: string;
  directory: string;
  drafts: DocumentDrafts;
  api: Api;
  t: Translate;
  onClose: () => void;
  onSaved: () => void;
  onOpenDirectory?: (path?: string) => void;
  onConfigureOpenViking: () => void;
}

type Target = { path: string; exists: boolean; branch?: string; notice?: string };
type Source =
  | { path: string; expectedBranch?: string }
  | ((signal: AbortSignal) => Promise<Target | { error: string }>);

/** The calling feature selects the target and injects its editor. This page owns reads and retries. */
export function DocumentPage({
  source,
  workspaceId,
  workspacePath,
  workspaceTitle,
  projectPath,
  directory,
  drafts: providedDrafts,
  api,
  t,
  onClose,
  onSaved,
  onOpenDirectory,
  onConfigureOpenViking,
  afterTitle,
  positions,
  feature,
  renderEditor,
  onBusy,
}: DocumentPageProps & {
  source: Source;
  feature: string;
  afterTitle?: React.ReactNode;
  renderEditor: (
    editor: React.ComponentProps<typeof WorkspaceDocument>,
    key: string,
  ) => React.ReactNode;
  onBusy?: (busy: boolean) => void;
}) {
  const hint = typeof source === 'function' ? '' : source.path;
  const [disk, setDisk] = React.useState<{ text: string; exists: boolean }>();
  const [loaded, setLoaded] = React.useState<(Target & { text: string }) | null>(null);
  const [error, setError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const [toolbar, setToolbar] = React.useState<HTMLDivElement | null>(null);
  const active = loaded?.path ?? '';
  const { editor, updateEditor, drafts, documentKey, storedAt } = useDocumentSession({
    workspaceId,
    workspacePath,
    workspaceTitle,
    projectPath,
    directory,
    active,
    providedDrafts,
    feature,
  });
  React.useEffect(() => {
    const controller = new AbortController();
    onBusy?.(true);
    setError('');

    const { signal } = controller;
    void (async () => {
      const target =
        typeof source === 'function'
          ? await source(signal)
          : { path: source.path, exists: true, branch: source.expectedBranch };
      signal.throwIfAborted();
      if ('error' in target) {
        setError(target.error);
        return;
      }
      const text = target.exists
        ? (await api.file(workspaceId, directory, target.path, signal, projectPath)).text
        : '';
      if (!signal.aborted) setLoaded({ ...target, text });
    })().catch((cause) => {
      if (!signal.aborted) setError(errorText(cause, t));
    });
    return () => controller.abort();
  }, [api, workspaceId, directory, projectPath, source, t, onBusy, revision]);
  React.useEffect(() => {
    if (!loaded) return;
    const restored = drafts.get(documentKey);
    setDisk({ text: loaded.text, exists: loaded.exists });
    updateEditor({
      ...restored,
      saved: restored?.saved ?? loaded.text,
      text: restored?.text ?? loaded.text,
      mode: restored?.mode ?? 'preview',
      exists: restored?.exists ?? loaded.exists,
      expectedBranch: restored?.expectedBranch ?? loaded.branch,
      busy: false,
    });
  }, [loaded, drafts, documentKey, updateEditor]);
  React.useEffect(() => {
    onBusy?.(!error && (editor?.busy ?? !loaded));
  }, [editor?.busy, loaded, error, onBusy]);
  const preview =
    loaded && editor
      ? {
          path: active,
          positions,
          t,
          toolbar,
          state: editor,
          conflict:
            disk && (disk.text !== editor.saved || disk.exists !== (editor.exists !== false))
              ? disk
              : undefined,
          onDisk: (text: string) => setDisk({ text, exists: true }),
          storedAt,
          onStateChange: updateEditor,
          api,
          workspaceId,
          directory,
          projectPath,
          onSaved: (text: string) => {
            setDisk({ text, exists: true });
            onSaved();
          },
          onCancel: onClose,
          onOpenDirectory,
          onConfigureOpenViking,
        }
      : null;
  return (
    <div className={css.container}>
      <section className={css.document} aria-label={feature}>
        <header className={`${css.documentHeader} ${afterTitle ? css.trailingHeader : ''}`}>
          <nav className={css.breadcrumb} aria-label={t('breadcrumb')}>
            <strong
              data-devdoc-tip={[projectPath, directory, active || hint].join('/')}
              aria-current="page"
            >
              {active || hint || feature}
            </strong>
            {editor && editor.text !== editor.saved && (
              <span role="img" aria-label={t('statusUnsaved')} className={css.dirty}>
                ●
              </span>
            )}
            {afterTitle}
          </nav>
          <div className={css.headerActions}>
            <div
              ref={setToolbar}
              className={css.documentActions}
              role="group"
              aria-label={t('fileDisplay')}
            />
          </div>
        </header>
        {loaded?.notice && (
          <p className={css.documentNote} role="status">
            {loaded.notice}
          </p>
        )}
        {error ? (
          <ReadStateGuide
            t={t}
            error={error}
            onRetry={() => setRevision((value) => value + 1)}
            onClose={onClose}
            closeLabel={t('cancel')}
          />
        ) : preview ? (
          <React.Fragment key={active}>
            {renderEditor({ ...preview, workspacePath }, documentKey)}
          </React.Fragment>
        ) : (
          <ReadStateGuide t={t} />
        )}
      </section>
    </div>
  );
}
