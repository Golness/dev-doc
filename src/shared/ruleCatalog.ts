import { AppError } from './errors';
import { transportErrors } from './errors/transport';

export function isCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 96 &&
    /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+$/.test(value)
  );
}
export function codes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 4096 ||
    !value.every(isCode) ||
    new Set(value).size !== value.length
  )
    throw new AppError(transportErrors.invalidResponse);
  return value;
}
export interface RuleCatalog {
  active: string[];
  invalid: string[];
  known: string[];
  deferred?: string[];
  complete: boolean;
}

export function parseRuleCatalog(value: Record<string, unknown>): RuleCatalog {
  const known = codes(value.known),
    active = codes(value.active),
    invalid = codes(value.invalid);
  const deferred = value.deferred === undefined ? [] : codes(value.deferred);
  const all = new Set(known),
    checked = new Set([...active, ...invalid, ...deferred]);
  if (
    !all.size ||
    typeof value.complete !== 'boolean' ||
    checked.size !== active.length + invalid.length + deferred.length ||
    (value.complete && all.size !== checked.size) ||
    [...checked].some((id) => !all.has(id))
  )
    throw new AppError(transportErrors.invalidResponse);
  return {
    active,
    invalid,
    known,
    ...(deferred.length ? { deferred } : {}),
    complete: value.complete,
  };
}

export interface Rule {
  id: string;
  title: string;
  path: string;
  body: string;
  context?: string;
  group: string;
}
/** The Worker verifies the directory against the publication before resolving rules. */
export function ruleDirectory(files: { path: string; text: string }[]) {
  const directory = files.find((file) => file.path === 'RULES.md')?.text ?? '';
  const rows = new Map<string, { path: string; title: string }>();
  for (const match of directory.matchAll(
    /^\| \[([^\]]+)\]\(([^#]+)#[^)]+\)(?:[ \t]*\|([^|\n]*))?/gm,
  )) {
    const [, id, path, title = ''] = match;
    if (isCode(id)) rows.set(id, { path, title: title.trim() });
  }
  return rows;
}

export function ruleIndex(files: { path: string; text: string }[]) {
  const index = new Map<string, Rule>();
  for (const { path, text } of files) {
    const group = path
      .split('/')
      .slice(0, /^(projects|stacks)\//.test(path) ? 2 : 1)
      .join('/');
    const [intro, ...sections] = text.split(/^## /m);
    const context = intro.replace(/<a id="[^"]+"><\/a>\s*$/, '').trim();
    for (const section of sections) {
      const heading = /^(\S+) ([^\n]+)\n/.exec(section);
      if (!heading || !isCode(heading[1])) continue;
      const id = heading[1];
      const body = section
        .slice(heading[0].length)
        .replace(/^\s*```rule-meta\r?\n[\s\S]*?\r?\n```\s*/, '')
        .replace(/<a id="[^"]+"><\/a>\s*$/, '')
        .trim();
      index.set(id, { id, title: heading[2].trim(), path, group, body, context });
    }
  }
  return index;
}
export function ruleState(id: string, catalog?: RuleCatalog) {
  if (catalog?.active.includes(id)) return 'active';
  if (catalog?.invalid.includes(id) || (catalog?.complete && !catalog.known.includes(id)))
    return 'invalid';
  return 'pending';
}
