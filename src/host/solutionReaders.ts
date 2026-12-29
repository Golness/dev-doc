import { readingList } from '../shared/ruleProject';
/** Read-only capabilities tied to one project and Git baseline, project index and document version. */
import { createHash } from 'node:crypto';
import { explicit, ruleFingerprint } from './rulePlan';
import { documents, type Reader } from './execution/resources';
import { object, textValue } from '../shared/agentValues';
import { AppError } from '../shared/errors';
import { agentErrors, runErrors } from '../shared/errors/agent';
import { ovErrors } from '../shared/errors/ov';
import { parseStandards } from '../shared/openviking';
import { ruleDirectory, ruleIndex } from '../shared/ruleCatalog';
import { projectNames, parseProject } from '../shared/ruleProject';
import { WORKTREE, solutionList, type SourceEvidence } from '../shared/solution';
import type { parseSelection } from '../shared/applicableRules';
import type { QueryStandards } from './ruleResolver';

const INDEX = 'viking://resources/development-standards/source-map.json';
type Input = ReturnType<typeof parseSelection>;
export type WorkerCall = (
  command: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

function limited(v: string) {
  if (Buffer.byteLength(v) > 512 * 1024) throw new AppError(runErrors.outputLimit);
  return v;
}
function scope(): never {
  throw new AppError(agentErrors.scope, 403);
}
function format(text: string) {
  return text
    .split('\n')
    .map((v, n) => n + 1 + ' ' + v)
    .join('\n');
}
function strings(items: unknown[]) {
  return items.map((i) => textValue(i, 256));
}
function serial(reader: Reader): Reader {
  let tail = Promise.resolve();
  return {
    ...reader,
    read(keys, signal) {
      const result = tail.then(() => {
        signal.throwIfAborted();
        return reader.read(keys, signal);
      });
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
}

type Stage = 'design' | 'coding' | 'review';
function projectStandards(input: Input, query: QueryStandards, stage: Stage) {
  const projects = projectNames(input.identity);
  const standards = async (paths: string[], signal: AbortSignal) => {
    const { project, ...data } = object(
      await query(
        {
          operation: 'standardTopics',
          stage,
          projects,
          paths,
          codes: input.selected,
          resolve: true,
        },
        signal,
      ),
      'project revision files catalog locations',
    );
    const lookup = parseProject(project);
    const snapshot = parseStandards(data);
    if (lookup.status !== 'ready' || !projects.includes(lookup.id) || !snapshot.catalog?.complete)
      throw new AppError(ovErrors.invalidResponse, 502);
    if (
      input.verification !== 'verified' ||
      input.fingerprint !== ruleFingerprint(input.documentRevision, lookup) ||
      [...lookup.required, ...input.selected].some((id) => !snapshot.catalog?.active.includes(id))
    )
      throw new AppError(runErrors.missingRules);
    return { lookup, snapshot };
  };
  return standards;
}
export async function standardsVersion(input: Input, query: QueryStandards, signal: AbortSignal) {
  const { lookup, snapshot } = await projectStandards(input, query, 'coding')([], signal);
  return JSON.stringify([snapshot.revision, lookup.version]);
}
const sourceDigest = (text: string) => createHash('sha256').update(text).digest('hex');

export async function verifySources(
  call: WorkerCall,
  signal: AbortSignal,
  head: string,
  roots: string[],
  evidence: Pick<SourceEvidence, 'path' | 'digest'>[],
  error: string,
) {
  const checked = new Map<string, string>();
  for (const { path, digest } of evidence) {
    if (!digest && !roots.includes(WORKTREE)) continue;
    signal.throwIfAborted();
    if (!checked.has(path)) {
      const file = object(
        await call({ kind: 'source', head, roots, source: path }, signal),
        'kind text',
      );
      if (file.kind !== 'solutionSource' || typeof file.text !== 'string') scope();
      checked.set(path, sourceDigest(file.text));
    }
    if (!digest || checked.get(path) !== digest) throw new AppError(error, 409);
  }
}

export async function solutionReaders(
  input: Input,
  path: string,
  head: string,
  roots: string[],
  call: WorkerCall,
  query: QueryStandards,
  signal: AbortSignal,
  stage: Stage,
  sections?: readonly { line: number }[],
  task?: {
    path: string;
    body: string;
    attachments?: ReadonlyMap<string, string>;
    focus?: string[];
    supplemental?: string[];
  },
) {
  const standards = projectStandards(input, query, stage);
  const { lookup, snapshot } = await standards([], signal);
  const rows = new Map(
    [...ruleDirectory(snapshot.files)].filter(
      ([id, r]) =>
        lookup.scopes.some((k) => r.path.startsWith(k + '/')) &&
        snapshot.locations?.[r.path]?.length &&
        !snapshot.catalog?.invalid.includes(id),
    ),
  );
  const readRules = new Set<string>();
  const ref = (code: string) =>
    createHash('sha256')
      .update(JSON.stringify([lookup.version, snapshot.revision, code]))
      .digest('hex');
  const supplementary = new Set(task?.supplemental);
  const extra = supplementary.size ? [...rows.keys()].filter((c) => supplementary.has(ref(c))) : [];
  if (extra.length !== supplementary.size) throw new AppError(runErrors.missingRules);
  const focus = task?.focus ?? input.selected;
  const mandatory = [...new Set([...lookup.required, ...focus, ...extra])];
  const protectedIds = new Set([
    ...lookup.required,
    ...input.added,
    ...explicit(input.requirement),
    ...explicit(input.design),
  ]);
  const canExclude = (id: string) => input.selected.includes(id) && !protectedIds.has(id);
  const missing = mandatory.filter((id) => !rows.has(id));
  if (missing.length) throw new AppError(ovErrors.invalidResponse, 502);
  const getRules = async (ids: string[], signal: AbortSignal) => {
    const paths = [...new Set(ids.map((id) => rows.get(id)?.path ?? scope()))];
    if (!paths.length) return '';
    const next = await standards(paths, signal);
    if (next.snapshot.revision !== snapshot.revision || next.lookup.version !== lookup.version)
      throw new AppError(ovErrors.conflict, 409);
    const rules = ruleIndex(next.snapshot.files);
    return ids
      .map((id) => {
        const r = rules.get(id);
        if (
          !r?.body ||
          !next.snapshot.catalog?.active.includes(id) ||
          r.path !== rows.get(id)?.path
        )
          throw new AppError(ovErrors.invalidResponse, 502);
        return snapshot.locations?.[r.path]?.join(' ') + '\n' + id + ' ' + r.title + '\n' + r.body;
      })
      .join('\n');
  };
  const reading = readingList(mandatory, lookup.readAlso);
  const required = await getRules(reading, signal);
  const listing = JSON.stringify({
    project: lookup.id,
    required: lookup.required,
    assigned: [...new Set([...focus, ...extra])],
    protected: input.selected.filter((c) => !canExclude(c)),
    stage,
    scenes: lookup.scenes,
    background: reading.filter((id) => !mandatory.includes(id)),
    topics: [...rows].map(([id, r]) => [id, r.title]),
  });
  const files = new Map([[path, format(input.requirement)]]);
  // Only expose the effective projection. Decisions, exclusions and local metadata stay private.
  files.set(
    path.replace(/需求文档\.md$/, '适用规范.md'),
    limited(['# 适用规范', ...input.selected.map((id) => '- ' + id)].join('\n')),
  );
  if (input.design.trim())
    files.set(
      path.replace(/需求文档\.md$/, '技术方案.md'),
      format(input.design) +
        (sections
          ? '\n章节序号与标题行号 ' + sections.map((v, i) => i + 1 + '=L' + v.line).join(' ')
          : ''),
    );
  if (task) {
    files.set(task.path, limited(task.body));
    for (const [name, text] of task.attachments ?? []) files.set(name, limited(text));
  }
  // Put large bodies in separate immutable resources, still in the same session.
  if (Buffer.byteLength(listing + '\n' + required) > 256 * 1024) {
    const parts = required.match(/[\s\S]{1,64000}/gu) ?? [];
    parts.forEach((part, i) => files.set(INDEX + '#rules-' + (i + 1), limited(part)));
    files.set(INDEX, limited(listing));
  } else files.set(INDEX, limited(listing + '\n' + required));
  const paths = [...files.keys()];
  const docs = documents(files);
  let prematureRead = false;
  const rules: Reader = serial({
    name: 'devdoc_rules',
    field: 'codes',
    description:
      'Read additional current rules by codes in the authorized index. Required and assigned rules are in devdoc_read. Other linked rules remain available here.',
    async read(keys, signal) {
      const ids = [...new Set(strings(keys))].filter(
        (id) => !readRules.has(id) && !mandatory.includes(id),
      );
      const additional = readingList(ids, lookup.readAlso).filter((id) => !reading.includes(id));
      const text = limited(await getRules(additional, signal));
      reading.push(...additional);
      ids.forEach((id) => readRules.add(id));
      return text || 'Already read';
    },
  });
  const tree = object(await call({ kind: 'files', head, roots }, signal), 'kind paths');
  if (tree.kind !== 'solutionFiles') scope();
  const names = solutionList(tree.paths, 30000);
  const handles = new Map(names.map((p, i) => [p, 'F' + (i + 1)]));
  if (!names.length) throw new AppError(runErrors.emptySource);
  const evidence: SourceEvidence[] = [];
  const discovered = new Map<string, string>();
  const search: Reader = {
    name: 'devdoc_files',
    field: 'terms',
    description:
      'Search project source paths by case-insensitive substrings. Use a few English class or feature names, not regex. Returns F numbers. Refine a broad term if results are limited.',
    async read(keys, signal) {
      signal.throwIfAborted();
      if (keys.length > 15) scope();
      return limited(
        strings(keys)
          .map((term) => {
            const matches = names.filter((p) => p.toLowerCase().includes(term.toLowerCase()));
            return (
              term +
              ' (' +
              matches.length +
              '):\n' +
              matches
                .slice(0, 80)
                .map((p) => {
                  const id = handles.get(p) ?? scope();
                  discovered.set(id, p);
                  return id + ' ' + p;
                })
                .join('\n')
            );
          })
          .join('\n'),
      );
    },
  };
  let total = 0;
  const cache = new Map<string, { lines: string[]; digest: string }>();
  const seen = new Map<string, number>();
  const source: Reader = serial({
    name: 'devdoc_source',
    field: 'files',
    description:
      'First devdoc_read every input path including the project index URI. Read source by F numbers from devdoc_files. Send up to 12 entries, e.g. F1:1-80 or F2:hrUserId for context near occurrences. F1 alone gives the first 100 lines. E numbers are evidence references, not line numbers.',
    async read(keys, signal) {
      if (keys.length > 12) scope();
      if (!docs.complete()) {
        prematureRead = true;
        scope();
      }
      const output: string[] = [];
      let used = total;
      const added = new Map<string, SourceEvidence>();
      for (const request of strings(keys)) {
        const [id, query] = request.split(':', 2);
        const name = discovered.get(id) ?? scope();
        let file = cache.get(id);
        if (!file) {
          if (cache.size >= 96) throw new AppError(runErrors.outputLimit);
          const item = object(
            await call({ kind: 'source', head, roots, source: name }, signal),
            'kind text',
          );
          if (item.kind !== 'solutionSource' || typeof item.text !== 'string') scope();
          file = { lines: item.text.split('\n'), digest: sourceDigest(item.text) };
          cache.set(id, file);
        }
        const { lines, digest } = file;
        const range = /^(\d+)-(\d+)$/.exec(query || '1-100');
        let ranges: Array<[number, number]> = [];
        if (range) {
          const first = Number(range[1]),
            last = Math.min(lines.length, Number(range[2]));
          if (first > 0 && first <= last && last - first < 200) ranges = [[first, last]];
        } else if (query) {
          for (let i = 0; i < lines.length && ranges.length < 6; i++) {
            if (!lines[i].toLowerCase().includes(query.toLowerCase())) continue;
            const from = Math.max(1, i - 4),
              to = Math.min(lines.length, i + 7),
              prev = ranges.at(-1);
            if (prev && prev[1] >= from) {
              if (to - prev[0] > 160) break;
              prev[1] = to;
            } else ranges.push([from, to]);
          }
        }
        output.push(
          id +
            ' ' +
            name +
            ' (' +
            lines.length +
            ' lines)' +
            (ranges.length ? '' : ' no matching lines'),
        );
        for (const [start, end] of ranges) {
          const ident = id + ' ' + start + '-' + end;
          const previous =
            seen.get(ident) ??
            (added.has(ident) ? evidence.length + [...added.keys()].indexOf(ident) + 1 : undefined);
          if (previous) {
            output.push('Already read E' + previous);
            continue;
          }
          const body = lines
            .slice(start - 1, end)
            .map((s, n) => start + n + ' ' + s)
            .join('\n');
          if (!lines.slice(start - 1, end).some((line) => line.trim())) continue;
          used += Buffer.byteLength(body);
          if (used > 1024 * 1024 || evidence.length + added.size >= 256)
            throw new AppError(runErrors.outputLimit);
          added.set(ident, {
            path: name,
            start,
            end,
            ...(!task && roots.includes(WORKTREE) ? { digest } : {}),
          });
          const index = evidence.length + added.size;
          output.push('E' + index + ' L' + start + '-' + end + '\n' + body);
        }
      }
      const result = limited(output.join('\n'));
      signal.throwIfAborted();
      for (const [key, span] of added) seen.set(key, evidence.push(span));
      total = used;
      return result;
    },
  });
  return {
    paths,
    docs,
    revision: JSON.stringify([snapshot.revision, lookup.version]),
    index: INDEX,
    readers: [docs.reader, rules, search, source],
    evidence,
    complete: docs.complete,
    missingInputs: () => prematureRead && !docs.complete(),
    codes: () => (docs.complete() ? [...new Set([...mandatory, ...readRules])] : []),
    assigned: () => [...new Set([...focus, ...extra, ...readRules])],
    canExclude,
    supplemental: () =>
      [...new Set([...mandatory, ...readRules])]
        .filter((c) => !input.selected.includes(c))
        .map(ref),
    async verifyFiles(signal: AbortSignal) {
      if (!roots.includes(WORKTREE)) return;
      const files = [...cache].map(([id, file]) => ({
        path: discovered.get(id) ?? scope(),
        digest: file.digest,
      }));
      await verifySources(
        call,
        signal,
        head,
        roots,
        files,
        stage === 'design' ? runErrors.staleSolution : runErrors.stalePlan,
      );
    },
    async verify(signal: AbortSignal) {
      await this.verifyFiles(signal);
      const next = await standards([], signal);
      if (next.snapshot.revision !== snapshot.revision || next.lookup.version !== lookup.version)
        throw new AppError(ovErrors.conflict, 409);
    },
  };
}
