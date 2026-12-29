import { workspaceErrors } from '../shared/errors/workspace';
import { realpath, stat, lstat } from 'node:fs/promises';
import { relative, isAbsolute, sep, join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { AppError } from '../shared/workspace';

interface Entry {
  path: string;
  folder: boolean;
  expectedRoot: string;
}
export async function resolveRevealTarget(directory: string, entry: Entry) {
  if (relative(directory, entry.expectedRoot) !== '')
    throw new AppError(workspaceErrors.gitChanged, 409);
  let current = directory;
  const parts = entry.path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part)))
    throw new AppError(workspaceErrors.pathOutsideWorkspace, 403);
  for (const part of parts) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw new AppError(workspaceErrors.pathOutsideWorkspace, 403);
  }
  if (relative(current, await realpath(current)) !== '')
    throw new AppError(workspaceErrors.pathOutsideWorkspace, 403);
  const info = await stat(current);
  if (entry.folder ? !info.isDirectory() : !info.isFile())
    throw new AppError(workspaceErrors.fileChanged, 409);
  return current;
}

/** Only hand off a checked directory or select a listed file. Never launch the document. */
export async function openDirectory(
  path: string,
  workspace: string,
  signal: AbortSignal,
  entry?: Entry,
): Promise<void> {
  const root = await realpath(workspace);
  const actual = await realpath(path);
  const rel = relative(root, actual);
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    !(await stat(actual)).isDirectory()
  ) {
    throw new AppError(workspaceErrors.pathOutsideWorkspace, 403);
  }
  const target = entry ? await resolveRevealTarget(actual, entry) : actual;
  const args =
    !entry || entry.folder
      ? [target]
      : process.platform === 'win32'
        ? ['/select,', target]
        : process.platform === 'darwin'
          ? ['-R', target]
          : [dirname(target)];
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const program =
      process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin'
          ? 'open'
          : 'xdg-open';
    const child = spawn(program, args, { stdio: 'ignore', detached: true, windowsHide: false });
    child.once('error', () => reject(new AppError(workspaceErrors.openDirectoryFailed, 500)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
