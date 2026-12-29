import { object, textValue, invalid, count, flag } from './agentValues';
import { parseJob } from './agentJobs';
import { DOCUMENT_TEXT_BYTES } from './protocol';
import { isCode } from './ruleCatalog';

// A standalone worktree scope is distinct from historical commit directories and ".".
export const WORKTREE = './';
export const SOLUTION_RECIPE = 'solution.v1';
export const SOLUTION_BYTES = 192 * 1024;
export interface SolutionTarget {
  workspaceId: string;
  directory: string;
  path: string;
  expectedProjectPath: string;
}
export type SolutionCommand = SolutionTarget & { operation: 'solution' } & (
    | { action: 'inspect' }
    | {
        action: 'generate';
        version: string;
        key: string;
        roots: string[];
        backend: string;
        approved: true;
      }
    | { action: 'discard'; id: string }
    | { action: 'evidence'; id: string; source: number }
    | { action: 'adopt'; id: string; sections: string[]; answers: string[] }
    | { action: 'adopt'; id: string; document: string; answers: string[] }
  );
export function solutionList(v: unknown, max = 4096) {
  if (!Array.isArray(v) || v.length > max) return invalid();
  return v.map((s: unknown) => textValue(s, 4096));
}
export function digest(v: unknown) {
  if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) return invalid();
  return v;
}
function headId(v: unknown) {
  if (typeof v !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)) return invalid();
  return v;
}
function paragraphs(v: unknown, max: number) {
  if (!Array.isArray(v) || v.length > max) return invalid();
  return v.map((item: unknown) => textValue(item, SOLUTION_BYTES));
}
export function parseSolutionCommand(v: Record<string, unknown>): SolutionCommand {
  const common = 'operation workspaceId directory path expectedProjectPath action';
  const target = {
    operation: 'solution' as const,
    workspaceId: textValue(v.workspaceId, 4096),
    directory: textValue(v.directory, 4096),
    path: textValue(v.path, 4096),
    expectedProjectPath: textValue(v.expectedProjectPath, 4096),
  };
  const action = v.action;
  switch (action) {
    case 'inspect':
      object(v, common);
      return { ...target, action };
    case 'generate': {
      object(v, common + ' version roots key backend approved');
      const roots = solutionList(v.roots, 32);
      if (
        (roots.includes(WORKTREE) && roots.length !== 1) ||
        !roots.length ||
        new Set(roots).size !== roots.length ||
        v.approved !== true
      )
        return invalid();
      return {
        ...target,
        action,
        version: digest(v.version),
        key: textValue(v.key, 128),
        backend: textValue(v.backend),
        roots,
        approved: true,
      };
    }
    case 'adopt':
      if (Object.hasOwn(v, 'document')) {
        object(v, common + ' id document answers');
        return {
          ...target,
          action,
          id: textValue(v.id),
          document: textValue(v.document, SOLUTION_BYTES),
          answers: paragraphs(v.answers, 16),
        };
      }
      object(v, common + ' id sections answers');
      return {
        ...target,
        action,
        id: textValue(v.id),
        sections: paragraphs(v.sections, 48),
        answers: paragraphs(v.answers, 16),
      };
    case 'evidence':
      object(v, common + ' id source');
      return { ...target, action, id: textValue(v.id), source: count(v.source, 256) || invalid() };
    case 'discard':
      object(v, common + ' id');
      return { ...target, action, id: textValue(v.id) };
    default:
      return invalid();
  }
}
export function parseBaseline(raw: unknown) {
  const v = object(raw, 'kind version branch head exists matched roots');
  if (v.kind !== 'solutionBaseline' || typeof v.branch !== 'string') return invalid();
  return {
    kind: 'solutionBaseline' as const,
    version: digest(v.version),
    branch: v.branch,
    head: headId(v.head),
    matched: flag(v.matched),
    exists: flag(v.exists),
    roots: solutionList(v.roots),
  };
}
function indices(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 128) return invalid();
  return [...new Set(raw.map((v: unknown) => count(v) || invalid()))];
}
export function parseSolutionOutput(raw: unknown) {
  const v = object(raw, 'sections questions');
  if (!Array.isArray(v.sections) || !v.sections.length || v.sections.length > 48) return invalid();
  const sections = v.sections.map((item: unknown) => {
    const a = object(item, 'title body lines sources');
    const title = textValue(a.title, 384);
    if (/[\r\n]/.test(title)) return invalid();
    return {
      title,
      body: textValue(a.body, SOLUTION_BYTES),
      lines: indices(a.lines),
      sources: indices(a.sources),
    };
  });
  return { sections, questions: solutionList(v.questions, 16) };
}
export interface SourceEvidence {
  path: string;
  start: number;
  end: number;
  digest?: string;
}
export function parseSourceEvidence(item: unknown): SourceEvidence {
  const hashed = typeof item === 'object' && item !== null && Object.hasOwn(item, 'digest');
  const a = object(item, hashed ? 'path start end digest' : 'path start end');
  const start = count(a.start),
    end = count(a.end);
  if (!start || end < start) return invalid();
  return {
    path: textValue(a.path, 4096),
    start,
    end,
    ...(hashed ? { digest: digest(a.digest) } : {}),
  };
}
export function parseArtifact(raw: unknown) {
  const v = object(
    raw,
    'reference version head roots backend sections questions evidence codes tokens',
  );
  if (!Array.isArray(v.evidence) || v.evidence.length > 256 || !v.evidence.length) return invalid();
  const evidence = v.evidence.map(parseSourceEvidence);
  const output = parseSolutionOutput({ sections: v.sections, questions: v.questions });
  const codes = solutionList(v.codes);
  if (
    !codes.every(isCode) ||
    output.sections.some((section) => section.sources.some((id) => id > evidence.length))
  )
    return invalid();
  return {
    ...output,
    evidence,
    codes,
    tokens: v.tokens === null ? null : count(v.tokens),
    reference: textValue(v.reference),
    version: digest(v.version),
    head: headId(v.head),
    roots: solutionList(v.roots, 32),
    backend: textValue(v.backend),
  };
}
export type SolutionArtifact = ReturnType<typeof parseArtifact>;
export function parseSolutionPage(value: unknown) {
  const v = object(value, 'baseline requirement design candidate job backend available');
  if (
    typeof v.requirement !== 'string' ||
    typeof v.design !== 'string' ||
    new TextEncoder().encode(v.design).length > DOCUMENT_TEXT_BYTES
  )
    return invalid();
  return {
    baseline: parseBaseline(v.baseline),
    requirement: v.requirement,
    design: v.design,
    candidate: v.candidate === null ? null : parseArtifact(v.candidate),
    job: v.job === null ? null : parseJob(v.job),
    backend: textValue(v.backend),
    available: flag(v.available),
  };
}
export type SolutionPage = ReturnType<typeof parseSolutionPage>;
