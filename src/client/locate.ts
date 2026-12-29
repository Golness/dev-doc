import type { Api } from './api';
import { AppError, type CreationContext, type Workspace } from '../shared/workspace';
import { workspaceErrors } from '../shared/errors/workspace';

export interface LocateSource {
  workspace: Workspace;
  context: CreationContext;
}
export type LocateChoice = { directory: string } | { create: true };

function sameTarget(first: CreationContext, next: CreationContext) {
  const candidates = new Set(first.candidates ?? []);
  const nextCandidates = new Set(next.candidates ?? []);
  return (
    candidates.size === nextCandidates.size &&
    [...candidates].every((path) => nextCandidates.has(path)) &&
    first.identity?.developer === next.identity?.developer &&
    first.identity?.branchKind === next.identity?.branchKind &&
    first.identity?.date === next.identity?.date &&
    first.identity?.title === next.identity?.title &&
    first.head === next.head &&
    first.branch === next.branch &&
    first.snapshot.projectPath === next.snapshot.projectPath &&
    first.existingDirectory === next.existingDirectory &&
    first.repository === next.repository &&
    first.ambiguous === next.ambiguous &&
    first.snapshot.exists === next.snapshot.exists
  );
}

/** An unresolved branch permits explicit selection. Ambiguity only permits confirmed candidates. */
export function locationOptions(context: CreationContext, latest?: string) {
  if (context.ambiguous) return context.candidates ?? [];
  const paths = context.snapshot.directories.map((item) => item.path);
  return latest && paths.includes(latest)
    ? [latest, ...paths.filter((path) => path !== latest)]
    : paths;
}

export async function locateSession(
  api: Api,
  sessionId: string,
  signal: AbortSignal,
  previous?: LocateSource,
  choice?: LocateChoice,
) {
  const changed = () => new AppError(workspaceErrors.gitChanged);
  if (!sessionId) throw new AppError(workspaceErrors.sessionWorkspaceMissing);
  const catalog = await api.catalog(sessionId, signal);
  signal.throwIfAborted();
  const workspace = catalog.workspaces.find((item) => item.id === catalog.currentWorkspaceId);
  if (!workspace) throw new AppError(workspaceErrors.sessionWorkspaceMissing);
  const context = await api.context(workspace.id, signal);
  signal.throwIfAborted();
  if (!context.repository) throw new AppError(workspaceErrors.gitNotRepository);
  if (
    choice &&
    (!previous ||
      previous.workspace.id !== workspace.id ||
      previous.workspace.path !== workspace.path ||
      !sameTarget(previous.context, context))
  )
    throw changed();
  const current = await api.catalog(sessionId, signal);
  signal.throwIfAborted();
  if (
    current.currentWorkspaceId !== workspace.id ||
    !current.workspaces.some((item) => item.id === workspace.id && item.path === workspace.path)
  )
    throw changed();
  const verified = await api.context(workspace.id, signal);
  signal.throwIfAborted();
  if (!sameTarget(context, verified)) throw changed();
  if (verified.ambiguous && !verified.candidates?.length)
    throw new AppError(workspaceErrors.locateAmbiguous);
  if (
    verified.existingDirectory &&
    !verified.snapshot.directories.some((item) => item.path === verified.existingDirectory)
  )
    throw changed();
  if (
    choice &&
    'directory' in choice &&
    (!previous ||
      ![previous.context, context, verified].every(
        (source) =>
          locationOptions(source).includes(choice.directory) &&
          source.snapshot.directories.some((item) => item.path === choice.directory),
      ))
  )
    throw changed();
  if (
    choice &&
    'create' in choice &&
    (verified.ambiguous || verified.identity || verified.existingDirectory)
  )
    throw changed();
  return { workspace, context: verified, catalog: current };
}
