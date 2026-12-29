import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parse } from 'smol-toml';
import { AppError } from '../../shared/errors';
import { settingsErrors } from '../../shared/errors/settings';
import type { TaskAccess } from '../execution/access';

// Codex merges MCP tables by server name. An empty table alone leaves existing servers active.
export async function disabledServers(settings: object, signal: AbortSignal) {
  const env =
    'env' in settings && settings.env && typeof settings.env === 'object' ? settings.env : {};
  const value = (key: string) => {
    const name = Object.keys(env).find((k) => k.toUpperCase() === key);
    const item: unknown = name ? Reflect.get(env, name) : process.env[key];
    return typeof item === 'string' && item ? item : undefined;
  };
  const root =
    value('CODEX_HOME') ??
    join(value(process.platform === 'win32' ? 'USERPROFILE' : 'HOME') ?? homedir(), '.codex');
  const fail = () => new AppError(settingsErrors.invalidConfig);
  if (!isAbsolute(root)) throw fail();
  const file = await open(join(root, 'config.toml'), 'r').catch((e) => {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return;
    throw fail();
  });
  if (!file) return [];
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw fail();
    const { mcp_servers: servers } = parse(await file.readFile({ encoding: 'utf8', signal }));
    if (servers === undefined) return [];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw fail();
    const names = Object.keys(servers);
    if (names.length > 128 || names.some((k) => k === 'devdoc' || !/^[a-z0-9_-]{1,80}$/i.test(k)))
      throw fail();
    return names.map((k) => 'mcp_servers.' + k + '.enabled=false');
  } catch {
    signal.throwIfAborted();
    // Never expose a TOML parser excerpt containing credentials.
    throw fail();
  } finally {
    await file.close();
  }
}

type Tools = Awaited<ReturnType<typeof import('./backends/mcp').openTools>>;
export function overrides(access: TaskAccess, tools: Tools | undefined, disabled: string[]) {
  // Process-local CLI overrides keep the native login, without copying auth.json or editing TOML.
  const mcp = tools
    ? '{devdoc={command=' +
      JSON.stringify(tools.spec.command) +
      ',args=' +
      JSON.stringify(tools.spec.args) +
      ',env_vars=["DEVDOC_MCP"]}}'
    : '{}';
  const flags = [
    'mcp_servers=' + mcp,
    ...disabled,
    'project_doc_max_bytes=0',
    'features.hooks=false',
    'features.plugins=false',
    'features.apps=false',
    'features.memories=false',
  ];
  if (access.edits === false) flags.push('sandbox_mode="read-only"');
  if (access.shell === false) flags.push('features.shell_tool=false');
  if (access.webSearch === false) flags.push('web_search="disabled"');
  if (access.multiAgent === false) flags.push('features.multi_agent=false');
  if (access.images === false)
    flags.push('features.view_image=false', 'features.image_generation=false');
  if (access.skills === false)
    flags.push('features.skill_search=false', 'features.skill_mcp_dependency_install=false');
  return flags.flatMap((f) => ['-c', f]);
}
