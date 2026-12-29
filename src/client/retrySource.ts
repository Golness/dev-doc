import type { Api } from './api';
import type { DocumentDraft, DocumentDrafts } from './drafts';
import type { WritingType } from '../shared/documentNames';
import { AppError, type Workspace } from '../shared/workspace';
import { workspaceErrors } from '../shared/errors/workspace';

interface Destination {
  workspaceId: string;
  directory: string;
  path: string;
  projectPath: string;
}
export type TaskRetry = Destination & { workspacePath: string } & (
    | { page: 'rules'; start: () => void }
    | { page: 'writing'; docType: WritingType; start: (source: DocumentDraft) => void }
  );
async function sourceExists(
  api: Api,
  workspace: Workspace,
  target: Destination,
  signal: AbortSignal,
) {
  const { projectPath, directory } = target;
  if (workspace.id !== target.workspaceId) throw new AppError(workspaceErrors.workspaceNotFound);
  const catalog = await api.catalog(undefined, signal);
  signal.throwIfAborted();
  if (!catalog.workspaces.some((item) => item.id === workspace.id && item.path === workspace.path))
    throw new AppError(workspaceErrors.workspaceNotFound);
  const view = await api.inspect(workspace.id, signal);
  signal.throwIfAborted();
  if (view.projectPath !== projectPath || !view.directories.some((item) => item.path === directory))
    throw new AppError(workspaceErrors.gitChanged);
  const listing = await api.files(workspace.id, directory, signal);
  signal.throwIfAborted();
  return listing.files.some((file) => file.path === target.path && !file.folder);
}
export async function verifyRetryTarget(
  api: Api,
  workspace: Workspace,
  target: Destination,
  signal: AbortSignal,
) {
  if (!(await sourceExists(api, workspace, target, signal)))
    throw new AppError(workspaceErrors.fileNotFound);
}
// A retry reads the latest authorized document. Never replay the previous model input.
export async function readRetrySource(
  api: Api,
  drafts: DocumentDrafts,
  workspace: Workspace,
  target: Destination,
  signal: AbortSignal,
): Promise<DocumentDraft> {
  const exists = await sourceExists(api, workspace, target, signal);
  const { projectPath, directory, path } = target;
  const saved = exists
    ? (await api.file(workspace.id, directory, path, signal, projectPath)).text
    : '';
  signal.throwIfAborted();
  const draft = drafts.get(
    JSON.stringify([workspace.id, workspace.path, projectPath, directory, path]),
  );
  if (draft && (draft.saved !== saved || (draft.exists !== false) !== exists))
    throw new AppError(workspaceErrors.fileChanged);
  const text = draft?.text ?? saved;
  if (!text.trim()) throw new AppError(workspaceErrors.fileNotFound);
  return draft ?? { text, saved, mode: 'preview', exists };
}
