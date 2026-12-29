import { headingLevels } from '../shared/markdownHeadings';
import { createHash } from 'node:crypto';
import { AppError } from '../shared/errors';
import { runErrors } from '../shared/errors/agent';
import { invalid, object } from '../shared/agentValues';
import {
  parsePlanState,
  parseSplit,
  ruleGaps,
  parseTaskPlan,
  type PlanSection,
  type PlanRules,
  type PlanPage,
  type TaskPlan,
  type TaskPlanCommand,
} from '../shared/taskPlan';
import { taskGraph } from '../shared/taskGraph';
import type { SourceEvidence } from '../shared/solution';
import { verifySources, type WorkerCall } from './solutionReaders';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function stalePlan(): never {
  throw new AppError(runErrors.stalePlan, 409);
}
export const planTarget = (target: string) => hash('task-plan:' + target);
export function compatibleDesign(design: string, head: string) {
  const declared = /^代码基线 ([\da-f]{40}|[\da-f]{64})\s*$/m.exec(design);
  return !!design.trim() && (!declared || declared[1] === head);
}

// Only generated bodies are nested. A reviewed document is never rewritten on read.
export function nestSectionBody(body: string) {
  const lines = body.split('\n');
  const levels = headingLevels(lines);
  const shift = levels.includes(1) ? 2 : levels.includes(2) ? 1 : 0;
  if (!shift) return body;
  return lines
    .map((line, i) => (levels[i] ? '#'.repeat(Math.min(shift, 6 - levels[i])) + line : line))
    .join('\n');
}

export function designSections(design: string): PlanSection[] {
  const lines = design.split('\n');
  const headings = headingLevels(lines).flatMap((level, i) => {
    if (level !== 2) return [];
    const title = lines[i].slice(2).trim();
    return title === '已确认事项' ? [] : [{ title, line: i + 1 }];
  });
  if (headings.length) return headings;
  const first = lines.findIndex((l) => l.trim());
  return first < 0
    ? []
    : [
        {
          line: first + 1,
          title:
            lines[first]
              .replace(/^#+\s*/, '')
              .trim()
              .slice(0, 128) || 'Markdown',
        },
      ];
}
// Fingerprint already cited lines and chapter ranges. Unmapped text is a separate
// guard so new requirements, shifted headings and new preambles force a full review.
function anchors(plan: Pick<TaskPlan, 'points' | 'sections'>, requirement: string, design: string) {
  const lines = requirement.split('\n'),
    chapters = design.split('\n');
  const covered = new Set(plan.points.flatMap((p) => p.lines));
  return [
    ...plan.points.map((p) => hash(JSON.stringify(p.lines.map((n) => lines[n - 1])))),
    ...plan.sections.map((s, i) =>
      hash(
        JSON.stringify(
          chapters.slice(s.line - 1, (plan.sections[i + 1]?.line ?? chapters.length + 1) - 1),
        ),
      ),
    ),
    hash(
      JSON.stringify([
        lines.filter((_, i) => !covered.has(i + 1)),
        chapters.slice(0, (plan.sections[0]?.line ?? 1) - 1),
      ]),
    ),
  ];
}
function impact(plan: TaskPlan, requirement: string, design: string, head: string, branch: string) {
  const next = anchors(plan, requirement, design);
  const changed = (i: number) => next[i] !== plan.anchors?.[i];
  const points = plan.points.flatMap((_, i) => (changed(i) ? [i + 1] : []));
  const sections = plan.sections.flatMap((_, i) =>
    changed(i + plan.points.length) ? [i + 1] : [],
  );
  const all =
    plan.branch !== branch ||
    plan.head !== head ||
    changed(next.length - 1) ||
    (!points.length && !sections.length);
  return { points, sections, all };
}
export function splitResult(
  raw: unknown,
  design: string,
  requirement: string,
  context: Omit<TaskPlan, 'points' | 'tasks' | 'sections' | 'batch' | 'suspects'>,
) {
  const { points, tasks, batch, suspects } = parseSplit(raw);
  const requirementLines = requirement.split('\n');
  const lines = new Set(points.flatMap((p) => p.lines));
  const sections = designSections(design);
  const cited = [...design.matchAll(/^需求依据　([L0-9、]+)\s*$/gm)].flatMap((m) =>
    m[1].split('、').map((s) => Number(s.slice(1))),
  );
  if ([...lines].some((n) => !requirementLines[n - 1]?.trim()) || cited.some((n) => !lines.has(n)))
    throw new AppError(runErrors.planEvidence);
  const ids = new Map(tasks.map((t) => [t.id, hash(context.reference + ':' + t.id)]));
  const key = (id: string) => ids.get(id) ?? invalid();
  const result = {
    ...context,
    batch,
    suspects,
    anchors: anchors({ sections, points }, requirement, design),
    sections,
    points,
    tasks: tasks.map((t) => ({ ...t, id: key(t.id), dependsOn: t.dependsOn.map(key) })),
  };
  if (
    tasks.some(
      (t) =>
        t.sources.some((n) => !context.evidence[n - 1]) ||
        t.sections.some((n) => !sections[n - 1]) ||
        t.points.some((n) => !points[n - 1]) ||
        t.codes.some((c) => !context.codes.includes(c)),
    )
  )
    throw new AppError(runErrors.planEvidence);
  return parseTaskPlan(result);
}
export async function evidenceLines(
  call: WorkerCall,
  signal: AbortSignal,
  head: string,
  roots: string[],
  source: SourceEvidence,
) {
  const reply = object(
    await call({ kind: 'source', head, roots, source: source.path }, signal),
    'kind text',
  );
  if (reply.kind !== 'solutionSource' || typeof reply.text !== 'string') return invalid();
  if (source.digest && hash(reply.text) !== source.digest) stalePlan();
  return reply.text
    .split('\n')
    .slice(source.start - 1, source.end)
    .map((line, i) => String(source.start + i).padStart(4) + '  ' + line)
    .join('\n');
}

function storedTasks(tasks: TaskPlan['tasks'], codes: string[]) {
  const index = new Map(codes.map((id, i) => [id, i]));
  return tasks.map(({ codes: links, ...task }) => ({
    ...task,
    ruleRefs: links.map((id) => index.get(id) ?? invalid()),
  }));
}

export function storedPlan({ codes, tasks, batch, suspects, ...plan }: TaskPlan) {
  const assigned = new Set(tasks.flatMap((t) => t.codes));
  if ([...batch, ...suspects.map((s) => s.code)].some((c) => assigned.has(c))) return invalid();
  return {
    ...plan,
    batchRefs: batch.map((c) => codes.indexOf(c)),
    suspects: suspects.map(({ code, ...s }) => ({ ...s, index: codes.indexOf(code) })),
    ruleCount: codes.length,
    tasks: storedTasks(tasks, codes),
  };
}

export class PlanStore {
  constructor(
    private readonly jobs: WorkerCall,
    private readonly scope: string,
    readonly target: string,
    private readonly version: string,
    private readonly signal: AbortSignal,
    private readonly rules: PlanRules,
  ) {}
  async change(change: object) {
    const payload = await this.jobs(
      {
        scope: this.scope,
        command: {
          op: 'taskPlan',
          target: this.target,
          version: this.version,
          change: JSON.stringify(change),
        },
      },
      this.signal,
    );
    const state = parsePlanState(payload, true, this.rules);
    for (const plan of [state.record, state.candidate]) {
      if (plan && !plan.reference.startsWith(this.target + '.')) stalePlan();
    }
    return state;
  }
  async operate(
    cmd: TaskPlanCommand,
    input: Omit<PlanPage, 'state' | 'compatible'>,
    call: WorkerCall,
    start: () => Promise<unknown>,
    check?: () => void,
  ) {
    const { baseline, design, requirement, available, backend } = input;
    const compatible = compatibleDesign(design, baseline.head);
    const history = 'history' in cmd ? cmd.history : undefined;
    const state = await this.change({ action: 'read', history });
    if (cmd.action === 'inspect') {
      const plan = state.record;
      return {
        ...input,
        compatible,
        state,
        ...(plan && plan.version !== baseline.version
          ? { impact: impact(plan, requirement, design, baseline.head, baseline.branch) }
          : {}),
      };
    }
    if (cmd.action === 'evidence') {
      const plan = state.record;
      if (
        !plan ||
        state.revision !== cmd.revision ||
        !baseline.matched ||
        plan.head !== baseline.head ||
        !plan.tasks.some((t) => t.sources.includes(cmd.source))
      )
        stalePlan();
      return evidenceLines(call, this.signal, plan.head, plan.roots, plan.evidence[cmd.source - 1]);
    }
    if (cmd.version !== baseline.version) stalePlan();
    if (cmd.action === 'keep' || cmd.action === 'replace') {
      if (!state.candidate || cmd.id !== state.job?.id || state.revision !== cmd.revision)
        stalePlan();
      if (
        cmd.action === 'replace' &&
        (!state.approved ||
          !compatible ||
          !baseline.matched ||
          state.candidate.version !== cmd.version ||
          state.candidate.rulesRevision !== this.rules.revision ||
          state.candidate.base !== cmd.revision)
      )
        stalePlan();
      if (cmd.action === 'replace') {
        const { head, roots, evidence } = state.candidate;
        await verifySources(call, this.signal, head, roots, evidence, runErrors.stalePlan);
      }
      await this.change({ action: cmd.action, id: cmd.id, revision: cmd.revision });
      return { saved: true };
    }
    if (
      !baseline.matched ||
      !compatible ||
      !requirement.trim() ||
      (state.job && !state.job.terminal)
    )
      stalePlan();
    if (cmd.action === 'approve') {
      await this.change({ action: 'approve' });
      return { saved: true };
    }
    if (!state.approved || state.revision !== cmd.revision || state.candidate) stalePlan();
    if (cmd.action === 'generate') {
      if (
        !available ||
        cmd.backend !== backend ||
        !cmd.approved ||
        cmd.roots.some((r) => !baseline.roots.includes(r))
      )
        stalePlan();
      return start();
    }
    const plan = state.record;
    if (
      !plan ||
      plan.version !== cmd.version ||
      plan.rulesRevision !== this.rules.revision ||
      (state.confirmed !== null) !== (cmd.action === 'revise')
    )
      stalePlan();
    if (
      cmd.action === 'confirm' &&
      (ruleGaps(plan).length || !taskGraph(plan.tasks, plan.points.length).ok)
    )
      throw new AppError(runErrors.malformedPlan);
    if (cmd.action === 'confirm')
      await verifySources(
        call,
        this.signal,
        plan.head,
        plan.roots,
        plan.evidence,
        runErrors.stalePlan,
      );
    check?.();
    const saved = await this.change({
      action: cmd.action,
      revision: cmd.revision,
      ...(cmd.action === 'save' ? { tasks: storedTasks(cmd.tasks, this.rules.selected) } : {}),
    });
    return { saved: true, revision: saved.revision };
  }
}
