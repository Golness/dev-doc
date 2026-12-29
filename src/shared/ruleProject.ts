import { AppError } from './errors';
import { transportErrors } from './errors/transport';
import { codes, isCode } from './ruleCatalog';
import { fields, record } from './commandFields';

function bad(): never {
  throw new AppError(transportErrors.invalidResponse, 502);
}
function name(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,255}$/.test(value)) bad();
  return value;
}
export function parseIdentity(input: unknown) {
  const v = record(input);
  const { source } = v;
  switch (source) {
    case 'declared':
      fields(v, ['source', 'id']);
      return { source, id: name(v.id) } as const;
    case 'names':
      fields(v, ['source', 'git', 'directory']);
      return {
        source,
        git: v.git === null ? null : name(v.git),
        directory: v.directory === null ? null : name(v.directory),
      } as const;
    case 'invalid':
    case 'duplicate':
    case 'unreadable':
      fields(v, ['source']);
      return { source } as const;
    default:
      return bad();
  }
}
export type Identity = ReturnType<typeof parseIdentity>;
export function projectNames(identity: Identity) {
  switch (identity.source) {
    case 'declared':
      return [identity.id];
    case 'names':
      return [
        ...new Set([identity.git, identity.directory].filter((s): s is string => s !== null)),
      ];
    default:
      return [];
  }
}

export function parseEntries(raw: unknown, id: string | null) {
  if (
    !Array.isArray(raw) ||
    raw.length > 1024 ||
    !raw.every(
      (s): s is string =>
        typeof s === 'string' &&
        ((id !== null && s === 'projects/' + id) ||
          (s !== 'projects' && s !== 'stacks' && /^(?:stacks\/)?[a-zA-Z0-9_-]{1,255}$/.test(s))),
    ) ||
    new Set(raw).size !== raw.length ||
    (raw.length && (!id || !raw.includes('projects/' + id)))
  )
    bad();
  return raw;
}

const failures = [
  'missing',
  'unsupported',
  'unregistered',
  'ambiguous',
  'invalid',
  'inactive',
] as const;
export function parseProject(input: unknown) {
  const v = record(input);
  if (v.status !== 'ready') {
    fields(v, ['status']);
    const status = failures.find((s) => s === v.status);
    if (!status) bad();
    return { status } as const;
  }
  fields(v, ['status', 'version', 'id', 'scopes', 'required', 'eligible', 'scenes', 'readAlso']);
  const id = name(v.id);
  const scopes = parseEntries(v.scopes, id);
  const version = v.version;
  if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) bad();
  if (scopes[0] !== 'projects/' + id || !Array.isArray(v.scenes) || v.scenes.length > 4096) bad();
  const required = codes(v.required);
  const eligible = codes(v.eligible);
  codes([...required, ...eligible]);
  const seen = new Set<string>();
  const scenes = v.scenes.map((raw: unknown) => {
    const item = record(raw);
    fields(item, ['when', 'ids']);
    const ids = codes(item.ids);
    if (
      !ids.length ||
      ids.some((code) => !eligible.includes(code)) ||
      typeof item.when !== 'string' ||
      !item.when.trim() ||
      item.when.length > 4096 ||
      seen.has(item.when)
    )
      bad();
    seen.add(item.when);
    return { when: item.when, ids };
  });
  const readAlso: Record<string, string[]> = {};
  for (const [code, links] of Object.entries(record(v.readAlso))) {
    const ids = codes(links);
    if (!isCode(code) || !ids.length || ids.includes(code)) bad();
    readAlso[code] = ids;
  }
  return { status: 'ready', version, id, scopes, required, eligible, scenes, readAlso } as const;
}

export type Lookup = ReturnType<typeof parseProject>;
export type ProjectRules = Pick<
  Extract<Lookup, { status: 'ready' }>,
  'required' | 'eligible' | 'scenes' | 'readAlso'
> & { entries: string[] };
export const problems = [...failures, 'malformed', 'duplicate', 'unreadable', 'unknown'] as const;
export const origins = ['declared', 'git', 'directory'] as const;
export function parseProjectBasis(v: Record<string, unknown>) {
  const project = v.project === null ? null : name(v.project);
  const entries = parseEntries(v.entries, project);
  const origin = v.origin === null ? null : origins.find((s) => s === v.origin);
  const problem = v.problem === null ? null : problems.find((s) => s === v.problem);
  if (
    origin === undefined ||
    problem === undefined ||
    !!project !== !!origin ||
    (problem && entries.length)
  )
    bad();
  return { project, entries, origin, problem };
}

/** Links expand the reading scope only. A cycle cannot promote a rule into the decision set. */
export function readingList(ids: string[], links: Record<string, string[]>) {
  const all = new Set(ids);
  for (const id of all) for (const next of links[id] ?? []) all.add(next);
  return [...all];
}
