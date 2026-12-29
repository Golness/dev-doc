import type { DocumentDrafts } from './drafts';
import { sidecars, type RequirementTarget } from '../shared/yunxiao';
import { yxErrors } from '../shared/errors/yx';
import type { Workspace } from '../shared/workspace';
import { requirementPath } from '../shared/documentNames';
import { AppError, type CreationContext } from '../shared/workspace';
import { workspaceErrors } from '../shared/errors/workspace';

export type Destination = { branch: string; directory: string; projectPath: string; path: string };

export type UpdatePreview = {
  parse: boolean;
  destination: Destination;
  target: RequirementTarget;
  subject: string;
  expectedRevision: string;
};
export type UpdateDialogState =
  | { step: 'checking' }
  | { step: 'ready'; preview: UpdatePreview }
  | { step: 'saving'; preview: UpdatePreview }
  | { step: 'failed'; message: string; parse: boolean; preview?: UpdatePreview };

/** A selected file never grants permission to synchronize a different branch or directory. */
export function requirementDestination(
  context: CreationContext,
  current?: Destination,
): Destination | undefined {
  const {
    branch,
    identity,
    existingDirectory: directory,
    snapshot: { projectPath },
  } = context;
  const target =
    branch && identity && directory && !context.ambiguous
      ? { branch, directory, projectPath, path: requirementPath(identity.title) }
      : undefined;
  if (
    current &&
    (!target ||
      current.branch !== target.branch ||
      current.directory !== target.directory ||
      current.projectPath !== target.projectPath ||
      current.path !== target.path)
  )
    throw new AppError(workspaceErrors.gitChanged);
  return target;
}

export function ensureSyncAvailable(
  drafts: DocumentDrafts,
  workspace: Workspace,
  { projectPath, directory, path }: Omit<Destination, 'branch'>,
  running: (key: string) => boolean,
) {
  for (const file of [path, ...sidecars]) {
    const key = JSON.stringify([workspace.id, workspace.path, projectPath, directory, file]);
    if (drafts.get(key)) throw new AppError(yxErrors.draft);
    if (running(key)) throw new AppError(workspaceErrors.fileChanged);
  }
}
