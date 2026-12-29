import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';

export interface WorkspaceBrowser {
  listDirectory(path: string, signal: AbortSignal): Promise<unknown>;
}
interface Directory {
  path: string;
  name: string;
}
export type ListDirectories = (
  path: string,
  signal: AbortSignal,
) => Promise<{
  children: Directory[];
  truncated: boolean;
}>;

function normalized(path: string) {
  return path.replaceAll('\\', '/').replace(/\/+$/, '');
}

/** A scan starts at the catalog root and descends only through validated direct child entries.
 *  The selected relative draft still goes through the Worker when the user saves it.
 */
export function directoryBrowser(service: WorkspaceBrowser): ListDirectories {
  return async (path, signal) => {
    signal.throwIfAborted();
    const result = await service.listDirectory(path, signal);
    signal.throwIfAborted();
    const invalid = () => new AppError(workspaceErrors.invalidPath);
    if (
      !result ||
      typeof result !== 'object' ||
      !('path' in result) ||
      typeof result.path !== 'string' ||
      normalized(result.path) !== normalized(path) ||
      !('truncated' in result) ||
      typeof result.truncated !== 'boolean' ||
      !('entries' in result) ||
      !Array.isArray(result.entries)
    )
      throw invalid();
    const children: Directory[] = [];
    for (const item of result.entries) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.name !== 'string' ||
        typeof item.path !== 'string'
      )
        throw invalid();
      const { name, path: child } = item;
      if (
        !name ||
        name === '.' ||
        name === '..' ||
        /[/\\:\0]/.test(name) ||
        normalized(child) !== normalized(path) + '/' + name
      )
        throw invalid();
      children.push({ name, path: child });
    }
    return { children, truncated: result.truncated };
  };
}
