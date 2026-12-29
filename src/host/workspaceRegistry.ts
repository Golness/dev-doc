import { isAbsolute } from 'node:path';
import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';
import type { HostWorkspace, RegisteredWorkspace, WorkspaceRegistry } from './contracts';

/** Only the first resource of the current default environment authorizes a local root. */
export function resolveWorkspace(
  registry: WorkspaceRegistry,
  entry: HostWorkspace,
): RegisteredWorkspace {
  try {
    const environment = entry.defaultEnvironmentId;
    if (!environment) throw new Error('Missing workspace environment');
    const path = registry.environments.mainDirectory(environment);
    if (!isAbsolute(path) || path.includes('\0')) throw new Error('Invalid workspace root');
    return { id: entry.id, title: entry.title, path, sessionIds: entry.sessionIds };
  } catch (cause) {
    throw new AppError(workspaceErrors.invalidPath, 409, { cause });
  }
}

/** Keep the actual registry entity for live membership and prototype methods. */
export function currentWorkspace<T extends HostWorkspace>(
  registry: WorkspaceRegistry<T>,
  expected: RegisteredWorkspace,
): T | undefined {
  const current = registry.list().find((entry) => entry.id === expected.id);
  if (!current) return undefined;
  try {
    return resolveWorkspace(registry, current).path === expected.path ? current : undefined;
  } catch {
    return undefined;
  }
}
