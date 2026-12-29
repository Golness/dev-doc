import * as React from 'react';
import { DocumentPage, type DocumentPageProps } from './DocumentPage';
import { workspaceErrors } from '../shared/errors/workspace';
import {
  designFor,
  matchesWritingType,
  writingPath,
  writingSuffixes,
  type WritingType,
} from '../shared/documentNames';
import { AppError } from '../shared/errors';
import { WritingEditor } from './WritingEditor';

interface Props extends DocumentPageProps {
  docType: WritingType;
  sourcePath?: string;
  onBusy?: (busy: boolean) => void;
}

/** The owning page fixes the document type. Drafts and AI reviews follow the exact file key. */
export function WritingDocument({ docType: type, sourcePath, onBusy, ...props }: Props) {
  const { api, workspaceId, workspacePath, projectPath, directory, drafts, t } = props;
  const resolve = React.useCallback(
    async (signal: AbortSignal) => {
      const context = await api.context(workspaceId, signal);
      signal.throwIfAborted();
      if (context.snapshot.projectPath !== projectPath)
        throw new AppError(workspaceErrors.gitChanged);
      const listing = await api.files(workspaceId, directory, signal);
      signal.throwIfAborted();
      const files = listing.files.filter((item) => !item.folder).map((item) => item.path);
      const matched =
        context.branch &&
        context.identity &&
        !context.ambiguous &&
        context.existingDirectory === directory;
      const expected =
        matched && context.identity
          ? writingPath(context.identity.title, writingSuffixes[type])
          : undefined;
      // Never derive the selected directory's filenames from another branch.
      const candidates = [
        ...new Set([
          ...files,
          ...drafts.paths([workspaceId, workspacePath, projectPath, directory]),
        ]),
      ].filter((path) => matchesWritingType(path, type));
      const creating =
        type === 'design' &&
        (sourcePath === expected ||
          files.some(
            (file) => matchesWritingType(file, 'requirement') && designFor(file) === sourcePath,
          ));
      if (sourcePath && !creating && !candidates.includes(sourcePath))
        return { error: t('FILE_NOT_FOUND') + ' ' + sourcePath };
      const path = sourcePath ?? expected ?? (candidates.length === 1 ? candidates[0] : undefined);

      if (!path)
        return { error: t(candidates.length ? 'writingMultiple' : 'writingBranchRequired') };
      return {
        path,
        exists: files.includes(path),
        branch: path === expected ? (context.branch ?? undefined) : undefined,
        notice: path === expected ? undefined : t('writingOffBranch'),
      };
    },
    [api, workspaceId, workspacePath, projectPath, directory, drafts, t, type, sourcePath],
  );
  return (
    <DocumentPage
      key={JSON.stringify([type, sourcePath])}
      {...props}
      feature={t(type === 'design' ? 'writingDesign' : 'writing')}
      source={resolve}
      renderEditor={(editor, key) => <WritingEditor {...editor} docType={type} documentKey={key} />}
      onBusy={onBusy}
    />
  );
}
