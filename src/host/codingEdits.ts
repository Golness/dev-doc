import { createHash } from 'node:crypto';
import { proofGroups, type ProofGroup } from '../shared/ruleEvidence';
import { AppError } from '../shared/errors';
import { runErrors } from '../shared/errors/agent';
import { count, object, textValue } from '../shared/agentValues';
import type { SourceEvidence } from '../shared/solution';
import { CHANGE_BYTES, type CodingState } from '../shared/coding';
import type { TaskPlan, CodingTask } from '../shared/taskPlan';
import type { WorkerCall } from './solutionReaders';

/** Reserve files cited only by other selected tasks. References can narrow a grant, never add to it. */
export function stepFiles(
  files: Record<string, string | null>,
  bindings: readonly { id: string; paths: string[] }[],
  task: string,
) {
  const own = new Set(bindings.find((b) => b.id === task)?.paths);
  const cited = new Set(bindings.flatMap((b) => b.paths));
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => own.has(path) || !cited.has(path)),
  );
}

/** Repairs address an explicit finding across the reviewed batch and retain the original grant. */
export function taskAssignment(
  state: CodingState,
  plan: TaskPlan,
  task: CodingTask,
  files = state.data.spec.files,
) {
  return {
    task,
    points: task.points.map((n) => plan.points[n - 1]),
    sections: task.sections.map((n) => plan.sections[n - 1]),
    sources: task.sources.map((n) => plan.evidence[n - 1]),
    writable: Object.entries(files).map(([path, base]) => ({
      path,
      create: base === null && !state.data.files.some((f) => f.path === path),
    })),
  };
}

function reject(code: string = runErrors.codingFormat): never {
  throw new AppError(code);
}
/** Only the declared text ranges may change. No command, path resolution or live file writes. */
export function parseEdits(raw: string, allowed: Record<string, string | null>) {
  try {
    const value = object(
      JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*)\x60\x60\x60$/i, '$1')),
      'summary edits groups',
    );
    if (!Array.isArray(value.edits) || value.edits.length > 128) return reject();
    if (!value.edits.length) return reject(runErrors.codingMissing);
    const edits = value.edits.map((item: unknown) => {
      const e = object(item, 'path start end text'),
        path = textValue(e.path, 512);
      if (!Object.hasOwn(allowed, path)) return reject(runErrors.codingScope);
      const start = count(e.start),
        end = count(e.end);
      if (
        start > end ||
        typeof e.text !== 'string' ||
        e.text.includes('\0') ||
        /\r(?!\n)/.test(e.text)
      )
        return reject();
      return { path, start, end, text: e.text.replaceAll('\r\n', '\n') };
    });
    return { summary: textValue(value.summary, 2048), edits, groups: proofGroups(value.groups) };
  } catch (e) {
    if (
      e instanceof AppError &&
      [String(runErrors.codingMissing), String(runErrors.codingScope)].includes(e.code)
    )
      throw e;
    return reject();
  }
}

export function overlay(call: WorkerCall, state: CodingState): WorkerCall {
  const modified = new Map(state.data.files.map((f) => [f.path, f.after]));
  return async (command, signal) => {
    signal.throwIfAborted();
    if (
      command.kind === 'source' &&
      typeof command.source === 'string' &&
      modified.has(command.source)
    )
      return { kind: 'solutionSource', text: modified.get(command.source) };
    const result = await call(command, signal);
    if (command.kind !== 'files') return result;
    const tree = object(result, 'kind paths');
    if (!Array.isArray(tree.paths)) return reject();
    return { ...tree, paths: [...new Set([...tree.paths, ...modified.keys()])] };
  };
}

export async function proposal(
  raw: string,
  state: CodingState,
  read: WorkerCall,
  head: string,
  roots: string[],
  evidence: SourceEvidence[],
  signal: AbortSignal,
  allowed = state.data.spec.files,
) {
  const { edits, summary, groups } = parseEdits(raw, allowed);
  const files = [];
  let bytes = 0;
  for (const path of new Set(edits.map((e) => e.path))) {
    const change = edits.filter((e) => e.path === path).sort((a, b) => b.start - a.start);
    const added =
      state.data.spec.files[path] === null && !state.data.files.some((f) => f.path === path);
    let before: string | null = null;
    let after: string;
    if (added) {
      const [one] = change;
      if (change.length !== 1 || one.start !== 0 || one.end !== 0) return reject();
      after = one.text.endsWith('\n') ? one.text : one.text + '\n';
    } else {
      const source = object(
        await read({ kind: 'source', source: path, roots, head }, signal),
        'kind text',
      );
      if (source.kind !== 'solutionSource' || typeof source.text !== 'string') return reject();
      before = source.text;
      // Clean files can be checked out as CRLF even when the candidate base is LF.
      if (!state.data.files.some((f) => f.path === path)) {
        const base = state.data.spec.files[path];
        const digest = (text: string) => createHash('sha256').update(text).digest('hex');
        if (digest(before) !== base) {
          const lf = before.replaceAll('\r\n', '\n');
          const crlf = lf.replaceAll('\n', '\r\n');
          if (digest(lf) === base) before = lf;
          else if (digest(crlf) === base) before = crlf;
          else return reject();
        }
      }
      const eol = before.includes('\r\n') ? '\r\n' : '\n';
      if (eol === '\r\n' && /(^|[^\r])\n/.test(before)) return reject();
      const lines = before.split(eol);
      let previous = lines.length + 1;
      for (const e of change) {
        if (
          !e.start ||
          e.end >= previous ||
          !evidence.some((v) => v.path === path && v.start <= e.start && v.end >= e.end)
        )
          return reject(runErrors.codingMissing);
        previous = e.start;
        lines.splice(e.start - 1, e.end - e.start + 1, e.text.replaceAll('\n', eol));
      }
      after = lines.join(eol);
    }
    if (!after.trim() || after === before || /^(?:<<<<<<< |>>>>>>> )/m.test(after)) return reject();
    const file = { path, before, after };
    bytes += Buffer.byteLength(JSON.stringify(file));
    if (bytes > CHANGE_BYTES) return reject(runErrors.outputLimit);
    files.push(file);
  }
  const sources = evidence.filter((s) => groups.some((g) => g.kind === 'existing' && within(g, s)));
  return { summary, files, groups, sources };
}

function within(g: ProofGroup, s: SourceEvidence) {
  return g.path === s.path && g.line >= s.start && g.line <= s.end;
}

interface ProofScope {
  codes(): string[];
  assigned(): string[];
  canExclude(id: string): boolean;
}

function missingCodes(groups: ProofGroup[], resources: ProofScope) {
  const due = new Set(resources.assigned());
  for (const group of groups) for (const code of group.codes) due.delete(code);
  return [...due];
}

export function checkGroups(
  groups: ProofGroup[],
  resources: ProofScope,
  files: { path: string; after: string }[],
  sources: SourceEvidence[] = [],
) {
  const read = new Set(resources.codes());
  for (const g of groups) {
    const file = files.find((f) => f.path === g.path);
    if (g.kind === 'existing') {
      if (file || !sources.some((s) => within(g, s))) return reject(runErrors.codingMissing);
    } else if (!file?.after.split('\n')[g.line - 1]?.trim()) return reject(runErrors.codingMissing);
    for (const code of g.codes) {
      if (!read.has(code) || (g.kind === 'outside' && !resources.canExclude(code)))
        return reject(runErrors.codingScope);
    }
  }
  if (missingCodes(groups, resources).length) return reject(runErrors.codingMissing);
}
