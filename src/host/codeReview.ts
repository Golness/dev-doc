import { createHash, randomBytes } from 'node:crypto';
import { parseJob } from '../shared/agentJobs';
import { object, invalid } from '../shared/agentValues';
import {
  parseReview,
  parseReport,
  REPAIR_RECIPE,
  REVIEW_RECIPE,
  REVIEW_LIMIT,
  isOpen,
  type ReviewRequest,
  type ReviewState,
} from '../shared/codeReview';
import { CHANGE_BYTES, type CodingState } from '../shared/coding';
import { AppError } from '../shared/errors';
import { runErrors, agentErrors } from '../shared/errors/agent';
import { WORKTREE, type SolutionTarget } from '../shared/solution';
import type { RegisteredWorkspace } from './contracts';
import type { Coding, DelegatedStart } from './coding';
import { checkGroups, proposal, overlay, taskAssignment } from './codingEdits';
import { scopeOf, parentId } from './execution/parents';
import type { ArtifactRecipe, Supervisor } from './execution/supervisor';
import type { Receipt, RunContext } from './execution/runner';
import { stalePlan } from './taskPlanning';

interface Selection {
  run: string;
  stamp: string;
  issue: number;
}
interface Grant {
  afterCommit?: Receipt['afterCommit'];
  scope: string;
  target: string;
  location: SolutionTarget;
  choice: Selection;
  policy: string;
  expires: number;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function deny(): never {
  throw new AppError(runErrors.policyDenied, 403);
}
function report(raw: string) {
  try {
    return parseReport(JSON.parse(raw));
  } catch {
    throw new AppError(runErrors.reviewIncomplete);
  }
}

// Require delivery of both complete sides, including files that the model never looked up by name.
function reviewFiles(state: ReviewState) {
  const attachments = new Map<string, string>();
  state.data.page.files.forEach((f, i) => {
    for (const side of ['before', 'after'] as const) {
      const body = f[side];
      if (body === null) continue;
      const numbered = body
        .split('\n')
        .map((s, n) => n + 1 + ' ' + s)
        .join('\n');
      let start = 0;
      for (let n = 1; start < numbered.length || n === 1; n++) {
        let end = Math.min(numbered.length, start + 32000);
        if (end < numbered.length && /[\ud800-\udbff]/.test(numbered.charAt(end - 1))) end--;
        const name = 'devdoc-review/' + (i + 1) + '-' + side + '-' + n + '.txt';
        attachments.set(
          name,
          f.path + ' · ' + side + ' · ' + n + '\n' + numbered.slice(start, end),
        );
        start = end;
      }
    }
  });
  return attachments;
}

export class CodeReview implements ArtifactRecipe {
  readonly maxRuns = 1;
  private readonly tickets = new Map<string, Grant>();
  private readonly running = new Map<string, Grant>();
  constructor(private readonly coding: Coding) {}
  plan(): never {
    return deny();
  }
  private send(scope: string, target: string, request: object, signal: AbortSignal) {
    return this.coding.send(scope, target, { action: 'review', request }, signal);
  }
  private async prepare(
    w: RegisteredWorkspace,
    target: string,
    location: SolutionTarget,
    choice: Selection,
    signal: AbortSignal,
    supervisor: Supervisor,
    executing = false,
  ) {
    const scope = scopeOf(w),
      { run, stamp, issue } = choice;
    const original = await this.coding.read(scope, target, signal);
    if (!original || original.job.id !== run || original.job.status !== 'succeeded')
      return stalePlan();
    const view = parseReview(
      await this.send(scope, target, { action: 'view', run, version: 0 }, signal),
      true,
    );
    const { page } = view.data;
    if (
      (!executing && view.data.stamp !== stamp) ||
      (issue ? !page.report : view.data.rounds >= REVIEW_LIMIT)
    )
      return stalePlan();
    const thread = page.threads[issue - 1];
    if (issue && (!thread || !isOpen(thread))) return stalePlan();
    const { spec } = original.data;
    const prepared = await this.coding.prepare(
      w,
      location,
      target,
      { ...spec, paths: Object.keys(spec.files) },
      signal,
      supervisor,
      issue ? 'coding' : 'review',
    );
    if (JSON.stringify(prepared.spec.files) !== JSON.stringify(spec.files)) return stalePlan();
    const policy = hash(JSON.stringify([scope, target, run, issue, prepared.spec.policy]));
    const state: CodingState = { ...original, data: { ...original.data, files: page.files } };
    return { prepared, state, view, policy };
  }
  async operate(
    w: RegisteredWorkspace,
    location: SolutionTarget,
    target: string,
    request: ReviewRequest | (Selection & DelegatedStart),
    signal: AbortSignal,
    supervisor?: Supervisor,
  ) {
    const scope = scopeOf(w);
    if (request.action === 'view' || request.action === 'decide' || request.action === 'note') {
      return parseReview(await this.send(scope, target, request, signal), true);
    }
    if (!supervisor) throw new AppError(agentErrors.unavailable, 503);
    const { run, stamp, issue } = request;
    const choice = { run, stamp, issue };
    for (const map of [this.running, this.tickets])
      for (const [key, g] of map) if (g.expires <= Date.now()) map.delete(key);
    const { policy, prepared, view } = await this.prepare(
      w,
      target,
      location,
      choice,
      signal,
      supervisor,
    );
    if ((view.job && !view.job.terminal) || (!issue && view.data.rounds >= REVIEW_LIMIT))
      return stalePlan();
    const backend = prepared.spec.backend;
    if (request.action === 'preview') {
      if (this.tickets.size >= 256) throw new AppError(runErrors.busy, 429);
      const ticket = randomBytes(32).toString('hex');
      this.tickets.set(ticket, {
        scope,
        target,
        location,
        choice,
        policy,
        expires: Date.now() + 300000,
      });
      return { ticket, backend, skill: prepared.skill ?? null };
    }
    const grant = this.tickets.get(request.ticket);
    if (
      !grant ||
      grant.policy !== policy ||
      grant.choice.stamp !== stamp ||
      grant.scope !== scope ||
      grant.expires <= Date.now() ||
      (request.action === 'start' && !request.approved)
    )
      return deny();
    if (request.action === 'authorized') await request.authorize(backend);
    if (this.tickets.get(request.ticket) !== grant || grant.expires <= Date.now()) return deny();
    this.tickets.delete(request.ticket);
    if (this.running.size >= 256) throw new AppError(runErrors.busy, 429);
    const { key } = request,
      ref = hash(policy + ':' + key);
    this.running.set(ref, {
      ...grant,
      ...(request.action === 'authorized'
        ? { expires: request.expires, afterCommit: request.afterCommit }
        : { expires: Date.now() + 3600000 }),
    });
    const r = object(
      await this.send(
        scope,
        target,
        { action: 'launch', run, stamp, issue, backend, policy, key, session: parentId(w) },
        signal,
      ),
      'kind job',
    );
    if (r.kind !== 'snapshot') return invalid();
    const job = parseJob(r.job);
    supervisor.changed(w, {
      operation: 'startAgentJob',
      workspaceId: w.id,
      recipe: issue ? REPAIR_RECIPE : REVIEW_RECIPE,
      inputRef: ref,
      key,
    });
    return job;
  }
  async execute(
    w: RegisteredWorkspace,
    reference: string,
    ctx: RunContext,
    supervisor: Supervisor,
  ): Promise<Receipt> {
    const [ref, step] = reference.split('.');
    const g = this.running.get(ref);
    if (!g || g.expires <= Date.now() || g.scope !== scopeOf(w)) return deny();
    const { choice, target, location } = g,
      { signal } = ctx;
    const refresh = async () => {
      const current = await this.prepare(w, target, location, choice, signal, supervisor, true);
      if (
        current.policy !== g.policy ||
        current.view.job?.terminal !== false ||
        current.view.data.issue !== choice.issue
      )
        return stalePlan();
      return current;
    };
    const { prepared, state, view } = await refresh();
    const { plan, call } = prepared;
    const { issue } = choice,
      { page, version } = view.data;
    const read = overlay(call, state);
    const tasks = state.data.order.map((id) => plan.tasks.find((t) => t.id === id) ?? stalePlan());
    const subject = page.threads[issue - 1];
    const pending = page.threads.flatMap((t, i) =>
      step === '2' && isOpen(t) && t.origin < version ? [{ issue: i + 1, ...t }] : [],
    );
    const role = view.data.rounds + 1;
    if (!issue && String(role) !== step) return stalePlan();
    const reviews = page.report?.reviews ?? [];
    const challenged = new Set(reviews.flatMap((r) => r.exceptions.map((e) => e.group)));
    const expected = page.groups.flatMap(({ proof }, i) =>
      role === 4 && !challenged.has(i + 1) && proof.kind === 'applied' ? [] : [i + 1],
    );
    const repairTask = subject?.finding.anchor.task;
    const focus = issue
      ? page.groups.filter((g) => g.task === repairTask).flatMap((g) => g.proof.codes)
      : role === 1
        ? [
            ...new Set([
              ...prepared.selection.selected,
              ...page.groups.flatMap((g) => g.proof.codes),
            ]),
          ]
        : role === 3
          ? []
          : role === 5
            ? [...new Set(reviews.flatMap((r) => r.exceptions.map((e) => e.code)))]
            : page.groups.flatMap((g, i) => (expected.includes(i + 1) ? g.proof.codes : []));
    const assignment = issue
      ? {
          ...taskAssignment(
            state,
            plan,
            tasks.find((t) => t.id === subject.finding.anchor.task) ?? stalePlan(),
          ),
          repair: {
            issue,
            version,
            subject,
            groups: page.groups.filter((g) => g.task === repairTask),
          },
        }
      : {
          role,
          expected,
          groups: page.groups.map(({ task, proof }, i) => ({
            task,
            group: i + 1,
            proof:
              role === 1 || role === 4
                ? { path: proof.path, line: proof.line, codes: proof.codes }
                : proof,
          })),
          previous:
            role === 5
              ? reviews.map(({ role, covered, summary, exceptions }) => ({
                  role,
                  covered,
                  summary,
                  exceptions,
                }))
              : [],
          tasks,
          points: plan.points,
          sections: plan.sections,
          sources: plan.evidence,
          version,
          followup: pending,
          files: page.files.map((f) => f.path),
          checks: 'not run',
        };
    const path = [location.expectedProjectPath, location.directory, location.path]
      .filter(Boolean)
      .join('/');
    const reviewFeedback = (
      body: ReturnType<typeof parseReport>,
      resources: Awaited<ReturnType<typeof import('./solutionReaders').solutionReaders>>,
    ) => {
      const readCodes = new Set(resources.codes());
      if (body.role !== role)
        return (
          'Wrong review round. Set role to ' +
          role +
          (role === 2
            ? '. Include one check for each task.'
            : '. Submit empty checks and followup arrays.') +
          ' Review the current round only.'
        );
      const missing = expected.filter((n) => !body.covered.includes(n));
      if (missing.length)
        return (
          'Review these uncovered group numbers before resubmitting: ' +
          missing.slice(0, 32).join(', ')
        );
      if (
        (role === 2 &&
          page.groups.some(
            ({ proof: g }) =>
              g.kind === 'existing' &&
              !resources.evidence.some(
                (s) => s.path === g.path && s.start <= g.line && g.line <= s.end,
              ),
          )) ||
        (role === 2
          ? body.checks.length !== tasks.length ||
            tasks.some((t) => !body.checks.some((c) => c.anchor.task === t.id))
          : body.checks.length !== 0) ||
        body.followup.length !== pending.length ||
        pending.some((p) => !body.followup.some((f) => f.issue === p.issue)) ||
        body.exceptions.some(
          (e) =>
            !readCodes.has(e.code) || (e.verdict === 'outside' && !resources.canExclude(e.code)),
        )
      )
        return 'Check manifest.role, expected group coverage and exception reads. Check existing proof lines with devdoc_source. Only role 2 must check every task and every pending followup exactly once.';
      const known = new Set(page.groups.flatMap((g) => g.proof.codes));
      const unaccounted = resources
        .codes()
        .filter(
          (code) =>
            !known.has(code) &&
            !prepared.selection.selected.includes(code) &&
            !body.findings.some((f) => f.level === 'block' && f.message.includes(code)),
        );
      if (unaccounted.length) {
        return (
          'Additional codes without a proof group: ' +
          unaccounted.slice(0, 32).join(', ') +
          '. For each, include the exact code in a block finding message. Cite the evidence and explain its applicability or why it needs review. Do not assume a violation from a read alone.'
        );
      }
      return undefined;
    };
    try {
      const { result, resources, tokens } = await this.coding.invoke(
        w,
        prepared,
        supervisor,
        ctx,
        read,
        path,
        {
          path: issue ? 'devdoc-review/repair.json' : 'devdoc-review/manifest.json',
          body: JSON.stringify(assignment),
          focus,
          supplemental: !issue && role === 1 ? plan.supplemental : [],
          attachments: issue ? undefined : reviewFiles(view),
        },
      );
      const body = issue
        ? {
            kind: 'repair',
            ...(await proposal(
              result.content,
              state,
              read,
              plan.head,
              [WORKTREE],
              resources.evidence,
              signal,
            )),
          }
        : { kind: 'report', ...report(result.content) };
      if ('groups' in body) checkGroups(body.groups, resources, body.files, body.sources);
      else if (reviewFeedback(body, resources)) throw new AppError(runErrors.reviewIncomplete);
      const candidate = JSON.stringify({ ...body, tokens, codes: resources.codes() });
      if (
        Buffer.byteLength(candidate) > CHANGE_BYTES ||
        Buffer.byteLength(JSON.stringify(candidate)) > 480 * 1024
      )
        throw new AppError(runErrors.outputLimit);
      await refresh();
      return {
        cleanup: 'confirmed',
        outcome: { kind: 'completed', candidate },
        afterCommit: issue || role === REVIEW_LIMIT ? g.afterCommit : undefined,
      };
    } catch (e) {
      if (e instanceof AppError && e.code === runErrors.invalidOutput && !issue)
        throw new AppError(runErrors.reviewIncomplete);
      if (e instanceof AppError && e.code === agentErrors.cleanup)
        return { cleanup: 'unknown', outcome: { kind: 'failed', code: e.code } };
      throw e;
    }
  }
}
