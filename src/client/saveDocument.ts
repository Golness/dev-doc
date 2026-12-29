import type { Api } from './api';
import type { DocumentDraft } from './drafts';
import type { ImageSelection } from '../shared/images';
import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';
import { requirementFor, requirementPath } from '../shared/documentNames';
import { stagedImage } from './draftImages';

/** Both single-file and tab-wide saves use the same baseline, branch and attachment checks. */
export async function saveDocument(
  api: Api,
  selection: ImageSelection,
  state: DocumentDraft,
  signal: AbortSignal,
) {
  const { workspaceId, directory, path, expectedProjectPath: projectPath } = selection;
  let expectedBranch = state.expectedBranch;
  if (requirementFor(path)) {
    const context = await api.context(workspaceId, signal);
    signal.throwIfAborted();
    if (
      !context.identity ||
      requirementFor(path) !== requirementPath(context.identity.title) ||
      !context.branch ||
      context.ambiguous ||
      context.snapshot.projectPath !== projectPath ||
      context.existingDirectory !== directory ||
      (expectedBranch && context.branch !== expectedBranch)
    ) {
      throw new AppError(workspaceErrors.gitChanged);
    }
    expectedBranch = context.branch;
  }
  let text = state.text;
  const references = new Set(text.match(stagedImage));
  if (references.size && state.exists !== false) {
    const current = await api.file(workspaceId, directory, path, signal, projectPath);
    if (current.text !== state.saved) throw new AppError(workspaceErrors.fileChanged);
  }
  // Upload immutable content-addressed assets before the body. Failed writes retain local references.
  for (const reference of references) {
    const data = state.images?.[reference];
    if (!data) throw new AppError(workspaceErrors.imageInvalid);
    const stored = await api.putImage(selection, data, signal);
    signal.throwIfAborted();
    text = text.replaceAll(reference, stored.source);
  }
  const result = await api.writeFile(
    workspaceId,
    directory,
    path,
    text,
    state.exists === false ? null : state.saved,
    signal,
    projectPath,
    expectedBranch,
  );
  signal.throwIfAborted();
  if (result.text !== text) throw new AppError(workspaceErrors.fileSaveUnconfirmed, 502);
  return { text, expectedBranch };
}
