import { solutionSchemas } from './solutionSchema';
import { Delivery } from './delivery';
import { Coding } from './coding';
import type { CodingCommand } from '../shared/coding';
import { TASK_RECIPE, type TaskPlanCommand } from '../shared/taskPlan';
import { isolatedAccess } from './execution/access';
import {
  PlanStore,
  planTarget,
  designSections,
  nestSectionBody,
  evidenceLines,
  splitResult,
  storedPlan,
  compatibleDesign,
} from './taskPlanning';
/** Owner-only solution workflow. Worker owns the draft, Host owns short-lived execution grants. */
import { createHash } from 'node:crypto';
import { AppError } from '../shared/errors';
import { agentErrors, runErrors } from '../shared/errors/agent';
import { workspaceErrors } from '../shared/errors/workspace';
import { object, invalid, textValue } from '../shared/agentValues';
import { parseSelection } from '../shared/applicableRules';
import { parseJob } from '../shared/agentJobs';
import {
  parseArtifact,
  parseBaseline,
  parseSolutionOutput,
  SOLUTION_BYTES,
  SOLUTION_RECIPE,
  type SolutionArtifact,
  type SolutionTarget,
  type SolutionCommand,
} from '../shared/solution';
import type { HostConfig } from '../shared/settings';
import { promptCatalog, resolvePromptSkill } from '../shared/prompts';
import type { RegisteredWorkspace } from './contracts';
import { scopeOf } from './execution/parents';
import { agentOperation, type ArtifactRecipe, type Supervisor } from './execution/supervisor';
import type { RunContext, Receipt, AfterCommit } from './execution/runner';
import { preparePrompt, type PromptContext } from './execution/prompt';
import { allowsFields } from './delegation/policy';
import { verifySources, solutionReaders, type WorkerCall } from './solutionReaders';
import type { QueryStandards } from './ruleResolver';

export interface Environment {
  request: WorkerCall;
  jobs: WorkerCall;
  query: QueryStandards;
  skills: PromptContext['skills'] & Pick<import('./execution/skills').PromptSkills, 'locate'>;
  config: Pick<HostConfig, 'delegationProvider' | 'subagentModel' | 'prompts' | 'promptExecutions'>;
}
interface Continuation {
  expires: number;
  policy: string;
  afterCommit?: AfterCommit;
  check: () => void;
  selection?: HostConfig['subagentModel'];
}
interface Permission {
  selection?: HostConfig['subagentModel'];
  afterCommit?: AfterCommit;
  type: 'solution' | 'taskPlan';
  base: number;
  workspace: string;
  target: SolutionTarget;
  roots: string[];
  version: string;
  rulesRevision: string;
  backend: string;
  policy: string;
  expires: number;
}
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
function stale(): never {
  throw new AppError(runErrors.staleSolution, 409);
}
function denied(): never {
  throw new AppError(runErrors.policyDenied, 403);
}
const fail = (code: string): Receipt => ({
  cleanup: 'confirmed',
  outcome: { kind: 'failed', code },
});
function location(w: RegisteredWorkspace, t: SolutionTarget) {
  return {
    id: w.id,
    workspace: w.path,
    directory: t.directory,
    path: t.path,
    expectedProjectPath: t.expectedProjectPath,
  };
}
function formatDesign(
  name: string,
  artifact: SolutionArtifact,
  review: Extract<SolutionCommand, { action: 'adopt' }>,
) {
  const { answers } = review;
  if (answers.length !== artifact.questions.length) return invalid();
  const parts = [
    '# ' + name.replace(/-?需求文档\.md$/, '') + ' 技术方案',
    '代码基线 ' + artifact.head,
    ...(artifact.evidence.some((e) => e.digest)
      ? ['源码依据来自生成时的工作区，可能包含未提交的修改。']
      : []),
  ];
  const references = artifact.sections.map(
    (s) =>
      '需求依据　' +
      s.lines.map((n) => 'L' + n).join('、') +
      '\n\n' +
      s.sources
        .map((n) => {
          const e = artifact.evidence[n - 1];
          return (
            '- ' +
            e.path +
            ' · L' +
            e.start +
            '–' +
            e.end +
            (e.digest ? ' · ' + e.digest.slice(0, 12) : '')
          );
        })
        .join('\n'),
  );
  if ('document' in review) {
    // Only bind evidence to unchanged headings. Free-form edits may reorder or remove sections.
    const lines = review.document.split('\n');
    const headings = designSections(review.document);
    if (
      headings.length === artifact.sections.length &&
      headings.every(
        ({ title, line }, i) =>
          title === artifact.sections[i].title && lines[line - 1].startsWith('## '),
      )
    ) {
      headings.forEach((_, i) => {
        const start = i ? headings[i].line - 1 : 0;
        const end = headings[i + 1]?.line;
        parts.push(
          lines
            .slice(start, end ? end - 1 : undefined)
            .join('\n')
            .trim(),
          references[i],
        );
      });
    } else {
      parts.push(review.document.trim(), '---', '**原方案生成依据**');
      artifact.sections.forEach((s, i) => parts.push(s.title, references[i]));
    }
  } else {
    const { sections } = review;
    if (sections.length !== artifact.sections.length) return invalid();
    artifact.sections.forEach((s, i) =>
      parts.push('## ' + s.title, sections[i].trim(), references[i]),
    );
  }
  if (answers.length)
    parts.push(
      '## 已确认事项',
      ...answers.map((answer, i) => artifact.questions[i] + '\n\n' + answer.trim()),
    );
  const text = parts.join('\n\n') + '\n';
  if (Buffer.byteLength(text) > 256 * 1024 || text.includes('\0'))
    throw new AppError(runErrors.outputLimit);
  return text;
}

export class Solutions implements ArtifactRecipe {
  readonly maxRuns = 1;
  private readonly permissions = new Map<string, Permission>();
  readonly coding: Coding;
  readonly delivery: Delivery;
  constructor(private readonly env: Environment) {
    this.delivery = new Delivery(this, env, () => ({
      backend: this.route(),
      policy: this.deliveryPolicy(),
    }));
    this.coding = new Coding(env, (w, t, signal) => this.inspect(w, t, signal));
  }
  private policy(type: Permission['type']) {
    return hash(
      JSON.stringify([
        this.env.config.prompts?.[type],
        promptCatalog[type].template,
        solutionSchemas[type],
        this.env.config.delegationProvider,
        this.env.config.subagentModel,
      ]),
    );
  }
  private deliveryPolicy() {
    return hash(
      JSON.stringify([
        this.policy('solution'),
        this.policy('taskPlan'),
        this.env.config.promptExecutions,
        this.env.config.prompts?.coding,
        this.env.config.prompts?.review,
        this.env.config.prompts?.applicableRules,
        this.env.config.prompts?.ruleJudgment,
      ]),
    );
  }
  private route() {
    const { delegationProvider, subagentModel } = this.env.config;
    return (
      delegationProvider ??
      'DSH / ' + (subagentModel ? subagentModel.provider + ' / ' + subagentModel.model : 'default')
    );
  }
  private worker(w: RegisteredWorkspace, t: SolutionTarget): WorkerCall {
    return (action, signal) =>
      this.env.request({ operation: 'solution', ...location(w, t), action }, signal);
  }
  async inspect(w: RegisteredWorkspace, t: SolutionTarget, signal: AbortSignal) {
    const call = this.worker(w, t);
    const baseline = parseBaseline(await call({ kind: 'baseline' }, signal));
    const selection = parseSelection(
      await this.env.request(
        { operation: 'applicableRules', ...location(w, t), change: { action: 'read' } },
        signal,
      ),
    );
    // Bind the selected supplemental codes as well as the Worker's document and Git snapshot.
    const version = hash(
      JSON.stringify([baseline.version, selection.documentRevision, selection.revision]),
    );
    return { baseline: { ...baseline, version }, fileVersion: baseline.version, selection, call };
  }
  plan(w: RegisteredWorkspace, ref: string) {
    const p = this.permissions.get(ref);
    if (!p || p.workspace !== scopeOf(w) || p.expires <= Date.now()) denied();
    const { directory, path, expectedProjectPath: project } = p.target;
    return {
      inputs: [ref],
      reduce: false,
      flow: { id: w.id, workspace: w.path, project, directory, path },
    };
  }
  private start(
    w: RegisteredWorkspace,
    t: SolutionTarget,
    target: string,
    rulesRevision: string,
    cmd: Extract<SolutionCommand | TaskPlanCommand, { action: 'generate' }>,
    supervisor: Supervisor,
    signal: AbortSignal,
    continuation?: Continuation,
  ) {
    if (
      continuation &&
      (continuation.expires <= Date.now() || continuation.policy !== this.deliveryPolicy())
    )
      denied();
    continuation?.check();
    const { workspaceId, backend } = cmd;
    const scope = scopeOf(w);
    const type = cmd.operation;
    const base = cmd.operation === 'taskPlan' ? cmd.revision : 0;
    const policy = this.policy(type);
    const ref =
      target +
      '.' +
      hash(JSON.stringify([cmd.version, rulesRevision, cmd.key, cmd.roots, policy, base]));
    for (const [key, p] of this.permissions)
      if (p.expires <= Date.now()) this.permissions.delete(key);
    if (this.permissions.size >= 256) throw new AppError(runErrors.busy, 429);
    this.permissions.set(ref, {
      workspace: scope,
      target: t,
      type,
      base,
      roots: cmd.roots,
      version: cmd.version,
      rulesRevision,
      backend,
      policy,
      expires: continuation?.expires ?? Date.now() + 3600000,
      afterCommit: continuation?.afterCommit,
      selection: continuation?.selection,
    });
    return agentOperation(
      { agentJobs: (body, signal) => this.env.jobs(object(body, 'scope command'), signal) },
      supervisor,
      w,
      {
        operation: 'startAgentJob',
        workspaceId,
        recipe: type === 'taskPlan' ? TASK_RECIPE : SOLUTION_RECIPE,
        inputRef: ref,
        key: cmd.key,
      },
      signal,
    );
  }
  async operate(
    w: RegisteredWorkspace,
    cmd: SolutionCommand | TaskPlanCommand | CodingCommand,
    signal: AbortSignal,
    supervisor?: Supervisor,
    continuation?: Continuation,
  ) {
    if (w.id !== cmd.workspaceId) denied();
    const { workspaceId, directory, path, expectedProjectPath } = cmd;
    const t = { workspaceId, directory, path, expectedProjectPath };
    const scope = scopeOf(w),
      target = hash(JSON.stringify([scope, directory, path, expectedProjectPath]));
    if (cmd.operation === 'coding')
      return this.coding.operate(w, t, target, cmd, signal, supervisor);
    const latest = async (review?: [string, string]) => {
      const v = object(
        await this.env.jobs(
          { scope, command: { op: 'solution', target, review: review ?? null } },
          signal,
        ),
        'kind job candidate intent',
      );
      if (v.kind !== 'solution' || (v.intent !== null && typeof v.intent !== 'string'))
        return invalid();
      const job = v.job === null ? null : parseJob(v.job);
      const candidate =
        v.candidate === null
          ? null
          : parseArtifact(JSON.parse(textValue(v.candidate, SOLUTION_BYTES)));
      if (
        candidate &&
        (!candidate.reference.startsWith(target + '.') || job?.status !== 'succeeded')
      )
        denied();
      return { job, candidate, intent: v.intent };
    };
    const { baseline, selection, call, fileVersion } = await this.inspect(w, t, signal);
    const provider = this.env.config.delegationProvider;
    const backend = this.route();
    const available =
      !!supervisor &&
      (!provider ||
        supervisor.delegations.supports(provider, [
          'text',
          'workspaceCwd',
          'toolGuard',
          'readers',
        ]));
    const plans = (version: string) =>
      new PlanStore(this.env.jobs, scope, planTarget(target), version, signal, selection);
    if (
      (cmd.action === 'generate' || cmd.action === 'replace' || cmd.action === 'confirm') &&
      selection.verification !== 'verified'
    )
      throw new AppError(runErrors.missingRules);
    if (cmd.operation === 'taskPlan') {
      return plans(fileVersion).operate(
        cmd,
        {
          baseline: { ...baseline, version: fileVersion },
          requirement: selection.requirement,
          design: selection.design,
          backend,
          available,
          rulesRevision: selection.revision,
        },
        call,
        () => {
          if (!supervisor || cmd.action !== 'generate') denied();
          return this.start(
            w,
            t,
            planTarget(target),
            selection.revision,
            cmd,
            supervisor,
            signal,
            continuation,
          );
        },
        continuation?.check,
      );
    }
    let { job, candidate, intent } = await latest();
    if (intent && job && candidate && hash(selection.design) === intent) {
      await latest([job.id, 'published']);
      candidate = null;
    }

    switch (cmd.action) {
      case 'generate': {
        if (!supervisor || !available || cmd.backend !== backend || cmd.approved !== true) denied();
        if (
          candidate ||
          !baseline.matched ||
          baseline.version !== cmd.version ||
          !selection.requirement.trim()
        )
          stale();
        if (cmd.roots.some((r) => !baseline.roots.includes(r))) denied();
        return this.start(w, t, target, selection.revision, cmd, supervisor, signal, continuation);
      }
      case 'evidence': {
        if (
          !candidate ||
          cmd.id !== job?.id ||
          candidate.head !== baseline.head ||
          !baseline.matched
        )
          stale();
        const source = candidate.evidence[cmd.source - 1];
        if (!source || !candidate.sections.some((section) => section.sources.includes(cmd.source)))
          denied();
        return evidenceLines(call, signal, candidate.head, candidate.roots, source);
      }
      case 'discard':
        if (!candidate || cmd.id !== job?.id) stale();
        await latest([cmd.id, 'discard']);
        return { saved: false };
      case 'adopt': {
        if (
          !candidate ||
          cmd.id !== job?.id ||
          candidate.version !== baseline.version ||
          !baseline.matched
        )
          stale();
        await verifySources(
          call,
          signal,
          candidate.head,
          candidate.roots,
          candidate.evidence,
          runErrors.staleSolution,
        );
        const text = formatDesign(path, candidate, cmd);
        continuation?.check();
        await latest([cmd.id, hash(text)]);
        continuation?.check();
        const saved = object(
          await call({ kind: 'adopt', version: fileVersion, text }, signal),
          'kind',
        );
        if (saved.kind !== 'solutionSaved') throw new AppError(workspaceErrors.fileChanged, 409);
        const savedInput = await this.inspect(w, t, signal);
        if (
          savedInput.selection.design !== text ||
          savedInput.selection.requirement !== selection.requirement ||
          savedInput.baseline.head !== baseline.head ||
          !savedInput.baseline.matched
        )
          stale();
        await plans(savedInput.fileVersion).change({ action: 'approve' });
        await latest([cmd.id, 'published']);
        this.delivery.adopted(w, t, fileVersion, savedInput.fileVersion);
        return { saved: true };
      }
      case 'inspect':
        return {
          baseline,
          requirement: selection.requirement,
          design: selection.design,
          job,
          candidate,
          available,
          backend,
        };
    }
  }
  async execute(
    w: RegisteredWorkspace,
    reference: string,
    ctx: RunContext,
    supervisor: Supervisor,
  ): Promise<Receipt> {
    const p = this.permissions.get(reference);
    this.plan(w, reference);
    if (!p || p.policy !== this.policy(p.type)) denied();
    const { signal } = ctx;
    const { baseline, selection, call, fileVersion } = await this.inspect(w, p.target, signal);
    const splitting = p.type === 'taskPlan';
    if (
      !baseline.matched ||
      (splitting ? fileVersion : baseline.version) !== p.version ||
      selection.revision !== p.rulesRevision ||
      selection.verification !== 'verified' ||
      (splitting && !compatibleDesign(selection.design, baseline.head))
    )
      return fail(splitting ? runErrors.stalePlan : runErrors.staleSolution);
    const { head } = baseline;
    const path = [p.target.expectedProjectPath, p.target.directory, p.target.path]
      .filter(Boolean)
      .join('/');
    let tools: Awaited<ReturnType<typeof solutionReaders>>;
    try {
      tools = await solutionReaders(
        selection,
        path,
        head,
        p.roots,
        call,
        this.env.query,
        signal,
        splitting ? 'coding' : 'design',
        splitting ? designSections(selection.design) : undefined,
      );
    } catch (e) {
      signal.throwIfAborted();
      return fail(
        e instanceof AppError && e.code === runErrors.emptySource ? e.code : runErrors.missingRules,
      );
    }
    const { prompts, delegationProvider, subagentModel } = this.env.config;
    const skill = resolvePromptSkill(p.type, prompts?.[p.type]);
    const values = {
      documents: JSON.stringify(tools.paths),
      index: tools.index,
      head,
      roots: JSON.stringify(p.roots),
    };
    const template = prompts?.[p.type]?.template.trim() || promptCatalog[p.type].template;
    if (!allowsFields(template, promptCatalog[p.type].variables, values)) denied();
    const { prepared } = await preparePrompt(
      {
        workspace: w,
        skills: this.env.skills,
        prompts,
        signal,
        executionMs: ctx.deadlineMs - Date.now(),
        requireSkill: !!skill,
      },
      p.type,
      values,
    );
    if (skill && !prepared.skill) return fail(agentErrors.skillUnavailable);
    if (p.policy !== this.policy(p.type)) denied();
    const executor = delegationProvider
      ? supervisor.delegations.scoped(delegationProvider, {
          readers: tools.readers.map((x) => x.name),
          skill: skill ?? undefined,
        })
      : supervisor;
    let tokens: number | null = 0;
    // DSH's schema subset cannot require nonempty arrays or check dynamic citations.
    // Reuse the final parser before capture and again after cleanup and baseline verification.
    const serialize = (raw: unknown) => {
      if (splitting) {
        const value = splitResult(raw, selection.design, selection.requirement, {
          evidence: tools.evidence,
          codes: selection.selected,
          supplemental: tools.supplemental(),
          library: hash(tools.revision),
          rulesRevision: selection.revision,
          version: p.version,
          reference,
          backend: p.backend,
          head,
          branch: baseline.branch,
          roots: p.roots,
          tokens: tokens || null,
          base: p.base,
        });
        if (value.suspects.some((s) => !tools.canExclude(s.code)))
          throw new AppError(runErrors.planEvidence);
        return JSON.stringify(storedPlan(value));
      }
      const output = parseSolutionOutput(raw);
      const lines = selection.requirement.split('\n');
      if (
        output.sections.some(
          (s) =>
            s.lines.some((n) => !lines[n - 1]?.trim()) ||
            s.sources.some((n) => !tools.evidence[n - 1]),
        )
      )
        throw new AppError(runErrors.missingEvidence);
      const value = parseArtifact({
        ...output,
        sections: output.sections.map((s) => ({ ...s, body: nestSectionBody(s.body) })),
        evidence: tools.evidence,
        codes: tools.codes(),
        version: p.version,
        reference,
        backend: p.backend,
        head,
        roots: p.roots,
        tokens: tokens || null,
      });
      return JSON.stringify(value);
    };
    const receipt = await executor.runOnce(
      w,
      {
        ...prepared,
        access: isolatedAccess,
        tools: [],
        readers: tools.readers,
        requireSkill: !!skill,
        selection: delegationProvider ? undefined : (p.selection ?? subagentModel),
        label: splitting ? 'DevDoc · 编码任务' : 'DevDoc · 技术方案',
        onUsage: (n) => {
          tokens = n === undefined || tokens === null ? null : tokens + n;
        },
      },
      ctx,
    );
    if (receipt.outcome.kind !== 'failed' || receipt.outcome.code !== runErrors.busy)
      this.permissions.delete(reference);
    if (receipt.cleanup !== 'confirmed' || receipt.outcome.kind !== 'completed') return receipt;
    signal.throwIfAborted();
    if (!tools.complete() || !tools.evidence.length) return fail(runErrors.missingEvidence);
    if (p.policy !== this.policy(p.type)) denied();
    await tools.verify(signal);
    receipt.afterCommit = p.afterCommit;
    const current = await this.inspect(w, p.target, signal);
    if (
      current.selection.revision !== selection.revision ||
      (splitting ? current.fileVersion : current.baseline.version) !== p.version
    )
      return fail(splitting ? runErrors.stalePlan : runErrors.staleSolution);
    try {
      const raw = receipt.outcome.candidate
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*)\x60\x60\x60$/i, '$1');
      const data = serialize(JSON.parse(raw));
      if (Buffer.byteLength(data) > SOLUTION_BYTES) return fail(runErrors.outputLimit);
      return { ...receipt, outcome: { kind: 'completed', candidate: data } };
    } catch (cause) {
      if (
        cause instanceof AppError &&
        (cause.code === runErrors.missingEvidence || cause.code === runErrors.planEvidence)
      )
        return fail(cause.code);
      return fail(splitting ? runErrors.malformedPlan : runErrors.malformedSolution);
    }
  }
}
