import * as React from 'react';
import { useNavigationLock } from './NavigationLockContext';
import { DocumentDrafts, type DocumentEditorState } from './drafts';

/** One shared editor session owns draft retention, synchronous save guards and navigation locks. */
export function useDocumentSession({
  workspaceId,
  workspacePath,
  workspaceTitle,
  projectPath,
  directory,
  active,
  providedDrafts,
  feature,
  onDirtyChange,
}: {
  workspaceId: string;
  workspacePath: string;
  workspaceTitle?: string;
  projectPath: string;
  directory: string;
  active: string;
  providedDrafts?: DocumentDrafts;
  feature: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const reportLock = useNavigationLock();
  const [localDrafts] = React.useState(() => new DocumentDrafts());
  const drafts = providedDrafts ?? localDrafts;
  const documentKey = JSON.stringify([workspaceId, workspacePath, projectPath, directory, active]);
  const [editor, setEditor] = React.useState<DocumentEditorState | null>(null);
  const editorRef = React.useRef<DocumentEditorState | null>(null);
  const updateEditor = React.useCallback(
    (value: DocumentEditorState | null) => {
      editorRef.current = value;
      setEditor(value);
      if (value) {
        drafts.set(documentKey, {
          saved: value.saved,
          text: value.text,
          mode: value.mode,
          exists: value.exists,
          expectedBranch: value.expectedBranch,
          images: value.images,
        });
      }
      onDirtyChange?.(!!value && (value.busy || value.text !== value.saved));
      reportLock(
        value && (value.busy || value.text !== value.saved)
          ? {
              workspace: { id: workspaceId, title: workspaceTitle ?? workspaceId },
              feature,
              resource: { kind: 'file', path: [projectPath, directory, active].join('/') },
              state: value.busy ? 'saving' : 'dirty',
            }
          : null,
      );
    },
    [
      drafts,
      documentKey,
      onDirtyChange,
      reportLock,
      workspaceId,
      workspaceTitle,
      feature,
      projectPath,
      directory,
      active,
    ],
  );
  React.useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const storedAt = React.useSyncExternalStore(drafts.subscribe, () =>
    drafts.persistedAt(documentKey),
  );
  return { editor, editorRef, updateEditor, drafts, documentKey, storedAt };
}
