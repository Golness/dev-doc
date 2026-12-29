import * as React from 'react';
import type { DocumentFile } from '../shared/files';
import type { Api } from './api';
import type { Translate } from './locale';
import type { DocumentDrafts, DocumentEditorState } from './drafts';
import { errorText } from './errors';
type ReadState =
  | { kind: 'empty' | 'loading' }
  | { kind: 'error'; error: string }
  | { kind: 'ready'; text: string };
// Listing and content reads are scoped to the mounted directory. Neither owns the draft.
export function useFileSnapshots({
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
}: {
  api: Api;
  workspaceId: string;
  workspacePath: string;
  projectPath: string;
  directory: string;
  active: string;
  documentKey: string;
  editorRef: React.RefObject<DocumentEditorState | null>;
  updateEditor: (state: DocumentEditorState | null) => void;
  drafts: DocumentDrafts;
  t: Translate;
  setRetained: React.Dispatch<React.SetStateAction<string[]>>;
  saving: boolean;
}) {
  const [files, setFiles] = React.useState<DocumentFile[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const [read, setRead] = React.useState<ReadState>({ kind: 'empty' });
  const [reading, setReading] = React.useState(false);
  const [refreshError, setRefreshError] = React.useState('');
  const [edition, setEdition] = React.useState(0);
  React.useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api
      .files(workspaceId, directory, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) {
          return;
        }
        setFiles(value.files);
        setRetained((previous) =>
          previous.filter(
            (name) =>
              value.files.some((item) => item.path === name) ||
              !!drafts.get(
                JSON.stringify([workspaceId, workspacePath, projectPath, directory, name]),
              ),
          ),
        );
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(errorText(cause, t));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [api, workspaceId, directory, projectPath, workspacePath, drafts, setRetained, revision, t]);
  React.useEffect(() => {
    setRefreshError('');
    setReading(!!active);
    if (!active) {
      setRead({ kind: 'empty' });
      return;
    }
    const controller = new AbortController();
    const initial = editorRef.current;
    if (!initial) setRead({ kind: 'loading' });
    void api
      .file(workspaceId, directory, active, controller.signal, projectPath)
      .then((value) => {
        if (controller.signal.aborted) return;
        const current = editorRef.current;
        // A save or a switch of document takes precedence over the older read.
        if (initial && (!current || current.busy || current.saved !== initial.saved)) return;
        if (!current) {
          const restored = drafts.get(documentKey);
          updateEditor({
            ...(restored ?? { saved: value.text, text: value.text, mode: 'preview' }),
            busy: false,
          });
        } else if (
          current === initial &&
          current.text === current.saved &&
          current.exists !== false &&
          current.saved !== value.text
        ) {
          // Recreate the editor only for a changed clean file. Preserve live edits and selection.
          updateEditor({ ...current, saved: value.text, text: value.text });
          setEdition((v) => v + 1);
        }
        setRead({ kind: 'ready', text: value.text });
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (initial) setRefreshError(errorText(cause, t));
        else setRead({ kind: 'error', error: errorText(cause, t) });
      })
      .finally(() => {
        if (!controller.signal.aborted) setReading(false);
      });
    return () => controller.abort();
  }, [
    api,
    workspaceId,
    projectPath,
    directory,
    active,
    revision,
    t,
    drafts,
    documentKey,
    editorRef,
    updateEditor,
  ]);
  function refreshFiles() {
    if (saving || loading || reading || read.kind === 'loading') {
      return;
    }

    // Retain filters and selection while reloading both server-owned snapshots.
    setLoading(true);

    setRevision((value) => value + 1);
  }
  return {
    reading,
    refreshError,
    edition,
    read,
    setRead,
    files,
    loading,
    error,
    refreshFiles,
    reload: () => setRevision((v) => v + 1),
  };
}
