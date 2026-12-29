import { createHash } from 'node:crypto';
import { lstat, realpath, readdir, readFile } from 'node:fs/promises';
import { join, resolve, basename, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../../../data/skill-manifest.json';
import { checkDeclaration, ensure, type Source } from '../../shared/skills';
import { validSkill, MAX_SKILL_BYTES } from '../../shared/prompts';
export interface SkillSummary {
  name: string;
  provider?: string;
  path?: string;
  resourceBase?:
    | { kind: 'directory'; path: string }
    | { kind: 'url'; url: string }
    | { kind: 'opaque'; description: string };
  invocation: { userInvocable: boolean };
}

export const providerName = 'dev-doc-bundled';
export const bundledNames = Object.keys(manifest);
export const hash = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const base = dirname(fileURLToPath(import.meta.url));
// Test bundles live one level under .cache. An installed plugin only uses its own sibling data.
const packageRoot =
  basename(base) === 'lib'
    ? dirname(base)
    : basename(dirname(base)) === '.cache'
      ? resolve(base, '../..')
      : resolve(base, '../../..');
export const skillRoot = join(packageRoot, 'data/skills');
export function contained(root: string, target: string) {
  const rel = relative(root, target);
  return !isAbsolute(rel) && !/^(\.\.)(?:[\\/]|$)/.test(rel);
}
export async function inspectDirectory(
  dir: string,
  name: string,
  signal: AbortSignal,
  source: Source,
) {
  ensure(validSkill(name) && isAbsolute(dir) && !(await lstat(dir)).isSymbolicLink());
  const root = await realpath(dir);
  if (source === 'bundled') {
    // Windows can spell the profile or temporary package root with an 8.3 alias.
    const parent = await realpath(skillRoot);
    ensure(!(await lstat(skillRoot)).isSymbolicLink() && root === join(parent, name));
  }
  const files: { path: string; size: number; sha256: string }[] = [];
  let bytes = 0,
    folders = 0;
  let entry = '',
    schema: unknown;
  const seen = new Set<string>();
  async function visit(path: string, depth: number) {
    signal.throwIfAborted();
    const full = join(root, path);
    const stat = await lstat(full);
    const key = path.toLowerCase();
    ensure(
      depth <= 12 &&
        !stat.isSymbolicLink() &&
        !seen.has(key) &&
        contained(root, await realpath(full)),
    );
    seen.add(key);
    if (stat.isDirectory()) {
      ensure(++folders <= 128);
      for (const child of await readdir(full)) {
        if (source === 'local' && child === '__pycache__') {
          ensure((await lstat(join(full, child))).isDirectory());
          continue;
        }
        ensure(
          !/^(?:\.env(?:\..*)?|\.git|__pycache__|node_modules|config\.local\.json|.*\.(?:pem|pfx|key|pyc))$/i.test(
            child,
          ) && !/[\\:\0]/.test(child),
        );
        await visit(path ? path + '/' + child : child, depth + 1);
      }
      return;
    }
    bytes += stat.size;
    ensure(
      stat.isFile() &&
        files.length < 512 &&
        stat.size <= 4 * 1024 * 1024 &&
        bytes <= 16 * 1024 * 1024,
    );
    const data = await readFile(full, { signal });
    ensure(data.length === stat.size);
    files.push({ path, size: data.length, sha256: hash(data) });
    if (path === 'SKILL.md' || path === 'devdoc.json') {
      ensure(data.length <= MAX_SKILL_BYTES);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      if (path === 'SKILL.md') entry = text;
      else schema = JSON.parse(text);
    }
  }
  await visit('', 0);
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const digest = hash(JSON.stringify(files));
  if (source === 'bundled')
    ensure(Object.entries(manifest).some(([key, m]) => key === name && digest === m.digest));
  const header = /^---\r?\n([\s\S]+?)\r?\n---\r?\n/.exec(entry);
  ensure(
    header &&
      header[1]
        .split(/\r?\n/)
        .some(
          (line) => line.trim() === 'name: ' + name || line.trim() === 'name: "' + name + '"',
        ) &&
      /^description:\s*\S/m.test(header[1]),
  );
  for (const [, ref] of entry.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    if (/^https?:\/\//.test(ref)) continue;
    const target = resolve(root, ref);
    ensure(
      contained(root, target) &&
        seen.has(relative(root, target).replaceAll('\\', '/').toLowerCase()),
    );
  }
  const content = entry.slice(header[0].length).trim();
  ensure(content);
  const declaration = schema === undefined ? undefined : checkDeclaration(name, schema);
  return { name, source, root, digest, files, content, declaration, path: join(root, 'SKILL.md') };
}
export type Directory = Awaited<ReturnType<typeof inspectDirectory>>;
export const builtin = (name: string, signal: AbortSignal) => {
  ensure(bundledNames.includes(name));
  return inspectDirectory(join(skillRoot, name), name, signal, 'bundled');
};
interface Candidate extends SkillSummary {
  description: string;
  source: 'bundled';
  provider: string;
  rank: number;
  locator: string;
  invocation: { userInvocable: true; modelInvocable: false };
  resourceBase: { kind: 'directory'; path: string };
  path: string;
}
type Options = { signal?: AbortSignal };
export type RegisterProvider = (
  create: (control: { invalidate(): void }) => {
    name: string;
    list(options: Options): Promise<{ candidates: Candidate[]; complete: boolean }>;
    get(
      item: { name: string },
      options: Options,
    ): Promise<
      | (SkillSummary & {
          content: string;
          description: string;
          source: 'bundled';
          provider: string;
          invocation: Candidate['invocation'];
        })
      | undefined
    >;
  },
) => () => void;
function candidate(item: Directory): Candidate {
  const description = Object.entries(manifest).find(([key]) => key === item.name)?.[1].description;
  ensure(description);
  return {
    name: item.name,
    description,
    path: item.path,
    provider: providerName,
    source: 'bundled',
    rank: 600,
    locator: item.path,
    resourceBase: { kind: 'directory', path: item.root },
    invocation: { userInvocable: true, modelInvocable: false },
  };
}
export function registerBuiltins(
  register: RegisterProvider,
  owner: AbortSignal,
  pending: Set<Promise<unknown>>,
) {
  const read = async (name: string, options: Options) => {
    const signal = options.signal ? AbortSignal.any([owner, options.signal]) : owner;
    const p = builtin(name, signal);
    pending.add(p);
    try {
      const item = await p;
      signal.throwIfAborted();
      return item;
    } finally {
      pending.delete(p);
    }
  };
  return register((control) => ({
    name: providerName,
    async list(options) {
      const candidates: Candidate[] = [];
      for (const name of bundledNames) {
        try {
          candidates.push(candidate(await read(name, options)));
        } catch {
          options.signal?.throwIfAborted();
          owner.throwIfAborted();
        }
      }
      return { candidates, complete: candidates.length === bundledNames.length };
    },
    async get(item, options) {
      if (!bundledNames.includes(item.name)) return;
      try {
        const dir = await read(item.name, options);
        const { rank: _rank, locator: _locator, ...summary } = candidate(dir);
        return { ...summary, content: dir.content };
      } catch {
        control.invalidate();
        options.signal?.throwIfAborted();
        owner.throwIfAborted();
        return;
      }
    },
  }));
}
