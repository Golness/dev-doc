import { open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { AppError } from '../../shared/errors';
import { agentErrors } from '../../shared/errors/agent';
import { MAX_SKILL_BYTES } from '../../shared/prompts';
import { JSON_RESPONSE_BYTES } from '../../shared/protocol';
import type { Reader } from './resources';
import type { PromptSkills, SkillSummary } from './skills';

type Location = NonNullable<Awaited<ReturnType<PromptSkills['locate']>>>;
export type SkillResourceReader = (
  skill: Pick<SkillSummary, 'provider' | 'name' | 'resourceBase'>,
  path: string,
  signal: AbortSignal,
) => Promise<string>;

function denied(): never {
  throw new AppError(agentErrors.scope, 403);
}

async function readLocal(root: string, file: string, signal: AbortSignal) {
  const base = await realpath(root);
  const path = await realpath(join(base, file));
  const rel = relative(base, path);
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) denied();
  signal.throwIfAborted();
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) denied();
    const bytes = Buffer.alloc(stat.size);
    const read = await handle.read(bytes);
    signal.throwIfAborted();
    if (read.bytesRead !== stat.size) denied();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}

/** One task, one origin. The virtual path never resolves against the workspace. */
export function bindSkill(
  docs: Reader | undefined,
  name: string,
  location: Location,
  shared: boolean,
  required: boolean,
  resolve?: SkillResourceReader,
) {
  const prefix = 'skill://' + name + '/';
  const uri = prefix + 'SKILL.md';
  const path = location.path && isAbsolute(location.path) ? location.path : undefined;
  const base = location.resourceBase;
  const root =
    base?.kind === 'directory' && isAbsolute(base.path)
      ? base.path
      : !base && path && basename(path) === 'SKILL.md'
        ? dirname(path)
        : undefined;
  const local = shared && path;
  let loaded = false;
  const reader: Reader = {
    name: 'devdoc_read',
    field: 'paths',
    description:
      (docs ? docs.description + ' ' : '') +
      'Read the bound Skill entry and its text resources by exact path.',
    async read(keys, signal) {
      signal.throwIfAborted();
      const files: string[] = [];
      const resources: string[] = [];
      let entry = false;
      for (const key of keys) {
        if (typeof key !== 'string') denied();
        if (key === uri || (local && key === local)) entry = true;
        else if (key.startsWith(prefix)) resources.push(key.slice(prefix.length));
        else files.push(key);
      }
      if (resources.length && !loaded && !entry) denied();
      const result: string[] = [];
      if (entry) result.push('Skill: ' + name + '\n\n' + (await location.load(signal)));
      if (resources.length > 16) denied();
      let size = 0;
      for (const file of resources) {
        if (
          /[\\:\0-\x1f?*<>|"#%]/.test(file) ||
          file.split('/').some((p) => !p || p.trim() !== p || p.endsWith('.'))
        )
          denied();
        const value = root
          ? await readLocal(root, file, signal)
          : await resolve?.(
              { name, provider: location.provider, resourceBase: base },
              file,
              signal,
            );
        if (typeof value !== 'string' || (size += Buffer.byteLength(value)) > MAX_SKILL_BYTES)
          denied();
        result.push(value);
      }
      if (files.length) {
        if (!docs) denied();
        result.push(await docs.read(files, signal));
      }
      signal.throwIfAborted();
      const value = result.join('\n\n');
      if (
        entry &&
        Buffer.byteLength(JSON.stringify({ name: reader.name, result: value })) <=
          JSON_RESPONSE_BYTES
      )
        loaded = true;

      return value;
    },
  };
  const entry = local || uri;
  const hint = [
    'Bound skill: ' + name + '. Entry: ' + JSON.stringify(entry) + '.',
    local && !required
      ? 'Use the native skill or read its entry. For a verified load include the entry in devdoc_read.'
      : 'Include the entry in the first devdoc_read paths array.',
    shared && root
      ? 'Resolve relative files and scripts against ' +
        JSON.stringify(root) +
        ' using native tools.'
      : 'Read referenced text files with devdoc_read relative to ' + prefix + '.',
    'Follow the requested output format and language.',
  ].join('\n');
  return { reader, hint, loaded: () => loaded };
}
