import { solutionSchemas } from './solutionSchema';
import { createHash, randomBytes } from 'node:crypto';
import { parseJob } from '../shared/agentJobs';
import { object, textValue, invalid } from '../shared/agentValues';
import {
  CODING_RECIPE,
  CHANGE_BYTES,
  manifest,
  parseCodingState,
  parsePreview,
  type CodingCommand,
  type CodingSelection,
} from '../shared/coding';
import { AppError } from '../shared/errors';
import { runErrors, agentErrors } from '../shared/errors/agent';
import { promptCatalog, resolvePromptExecution, resolvePromptSkill } from '../shared/prompts';
import { WORKTREE, type SolutionTarget } from '../shared/solution';
import type { RegisteredWorkspace } from './contracts';
import { isolatedAccess } from './execution/access';
import { scopeOf, parentId } from './execution/parents';
import type { ArtifactRecipe, Supervisor } from './execution/supervisor';
import type { Receipt, RunContext } from './execution/runner';
import type { Environment, Solutions } from './solution';
import { solutionReaders, standardsVersion } from './solutionReaders';
import { PlanStore, stalePlan, compatibleDesign, planTarget } from './taskPlanning';
import { CodeReview } from './codeReview';
import { checkGroups, overlay, proposal, stepFiles, taskAssignment } from './codingEdits';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** Not a wire command. Only the owner of the current delivery grant can supply these callbacks. */
export interface DelegatedStart {
  action: 'authorized';
  ticket: string;
  key: string;
  expires: number;
  authorize: (backend: string) => Promise<void>;
  afterCommit?: Receipt['afterCommit'];
}
interface Grant {
  afterCommit?: Receipt['afterCommit'];
  scope: string;
  target: string;
  location: SolutionTarget;
  expires: number;
  digest: string;
}
const deny = (): never => {
  throw new AppError(runErrors.policyDenied, 403);
};
const taskPath = 'devdoc-task/assignment.json';

export class Coding implements ArtifactRecipe {
  readonly maxRuns = 1;
  readonly review = new CodeReview(this);
  private readonly approvals = new Map<string, Grant>();
  private readonly running = new Map<string, Grant>();
  constructor(
    private readonly env: Environment,
    private readonly inspect: Solutions['inspect'],
  ) {}
  // Only the dedicated approval operation can create a coding batch.
  plan(): never {
    return deny();
  }
  send(scope: string, target: string, change: object, signal: AbortSignal) {
    return this.env.jobs(
      { scope, command: { op: 'coding', target, change: JSON.stringify(change) } },
      signal,
    );
  }
  async read(scope: string, target: string, signal: AbortSignal) {
    return parseCodingState(await this.send(scope, target, { action: 'read' }, signal), true);
  }
  async prepare(
    w: RegisteredWorkspace,
    location: SolutionTarget,
    target: string,
    input: CodingSelection,
    signal: AbortSignal,
    supervisor: Supervisor,
    scene: 'coding' | 'review' = 'coding',
  ) {
    const { revision, version, selected, paths, resume } = input;
    const scope = scopeOf(w);
    const { baseline, selection, fileVersion, call } = await this.inspect(w, location, signal);
    const { head, branch } = baseline;
    if (
      fileVersion !== version ||
      selection.verification !== 'verified' ||
      !baseline.matched ||
      !selection.requirement.trim() ||
      !compatibleDesign(selection.design, head)
    )
      stalePlan();
    const state = await new PlanStore(
      this.env.jobs,
      scope,
      planTarget(target),
      version,
      signal,
      selection,
    ).change({
      action: 'read',
    });
    const plan = state.record;
    if (
      !plan ||
      !state.confirmed ||
      !state.approved ||
      state.revision !== revision ||
      state.candidate ||
      (state.job && !state.job.terminal) ||
      plan.version !== version ||
      plan.rulesRevision !== selection.revision ||
      plan.head !== head ||
      plan.branch !== branch ||
      !baseline.roots.includes(WORKTREE)
    )
      return stalePlan();
    const { promptExecutions, subagentModel: selectionModel, prompts } = this.env.config;
    const route = resolvePromptExecution(scene, promptExecutions);
    const skill = resolvePromptSkill(scene, prompts?.[scene]);
    if (
      route.mode === 'delegation' &&
      !supervisor.delegations.supports(route.provider, [
        'text',
        'workspaceCwd',
        'toolGuard',
        'readers',
      ])
    )
      return deny();
    // Resolve the DSH default before approval. A changed destination invalidates the grant.
    const subagentModel =
      route.mode === 'subagent' ? await supervisor.resolveModel(signal, selectionModel) : undefined;
    const backend = subagentModel
      ? 'DSH / ' + subagentModel.provider + ' / ' + subagentModel.model
      : route.mode === 'delegation'
        ? route.provider
        : deny();
    if (skill && !(await this.env.skills.locate(w.path, skill, signal)))
      throw new AppError(agentErrors.skillUnavailable);
    const manifestReply = object(
      await call({ kind: 'coding', head, roots: plan.roots, paths }, signal),
      'kind text',
    );
    if (manifestReply.kind !== 'solutionSource') return invalid();
    const files = manifest(JSON.parse(textValue(manifestReply.text, 65536)));
    if (paths.length !== Object.keys(files).length || paths.some((p) => !Object.hasOwn(files, p)))
      return deny();
    const library = await standardsVersion(selection, this.env.query, signal);
    if (hash(library) !== plan.library) return stalePlan();
    const policy = hash(
      JSON.stringify([
        route,
        subagentModel,
        prompts?.[scene],
        promptCatalog[scene].template,
        solutionSchemas[scene],
        library,
        baseline.version,
        selection.revision,
        plan.reference,
        plan.roots,
      ]),
    );
    return {
      scene,
      settings: { prompts, promptExecutions },
      spec: { policy, backend, version, revision, files, selected, resume },
      plan,
      call,
      selection,
      route,
      library,
      skill,
      subagentModel,
    };
  }
  async operate(
    w: RegisteredWorkspace,
    location: SolutionTarget,
    target: string,
    cmd: CodingCommand | (CodingSelection & DelegatedStart),
    signal: AbortSignal,
    supervisor?: Supervisor,
  ) {
    const scope = scopeOf(w);
    if (cmd.action === 'review')
      return this.review.operate(w, location, target, cmd.request, signal, supervisor);
    if (cmd.action === 'inspect')
      return (await this.read(scope, target, signal)) ?? { job: null, data: null };
    if (!supervisor) throw new AppError(agentErrors.unavailable, 503);
    for (const map of [this.approvals, this.running])
      for (const [ref, g] of map) if (g.expires <= Date.now()) map.delete(ref);
    const { spec, skill } = await this.prepare(w, location, target, cmd, signal, supervisor);
    if (cmd.action === 'preview') {
      const result = object(
        await this.send(scope, target, { action: 'preview', spec }, signal),
        'kind job data',
      );
      if (result.kind !== 'coding' || result.job !== null) return invalid();
      const data = object(JSON.parse(textValue(result.data, 16384)), 'digest order completed');
      const ticket = randomBytes(32).toString('hex');
      const preview = parsePreview({
        ticket,
        skill: skill ?? null,
        order: data.order,
        completed: data.completed,
        backend: spec.backend,
        files: spec.files,
      });
      if (this.approvals.size >= 256) throw new AppError(runErrors.busy, 429);
      this.approvals.set(ticket, {
        scope,
        target,
        location,
        digest: textValue(data.digest),
        expires: Date.now() + 300000,
      });
      return preview;
    }
    const grant = this.approvals.get(cmd.ticket);
    if (
      !grant ||
      grant.scope !== scope ||
      grant.target !== target ||
      grant.expires <= Date.now() ||
      (cmd.action === 'start' && (!cmd.approved || !cmd.checks))
    )
      return deny();
    if (cmd.action === 'authorized') await cmd.authorize(spec.backend);
    if (this.approvals.get(cmd.ticket) !== grant || grant.expires <= Date.now()) return deny();
    this.approvals.delete(cmd.ticket);
    const { digest } = grant,
      key = cmd.key;
    const ref = hash(digest + ':' + key);
    if (this.running.size >= 256) throw new AppError(runErrors.busy, 429);
    // Register before commit: the dispatcher may claim immediately, even after a lost HTTP reply.
    this.running.set(ref, {
      ...grant,
      ...(cmd.action === 'authorized'
        ? { expires: cmd.expires, afterCommit: cmd.afterCommit }
        : { expires: Date.now() + 3600000 }),
    });
    const reply = object(
      await this.send(
        scope,
        target,
        { action: 'start', spec, key, digest, session: parentId(w) },
        signal,
      ),
      'kind job',
    );
    if (reply.kind !== 'snapshot') return invalid();
    const job = parseJob(reply.job);
    supervisor.changed(w, {
      operation: 'startAgentJob',
      workspaceId: w.id,
      recipe: CODING_RECIPE,
      inputRef: ref,
      key,
    });
    return job;
  }
  async invoke(
    w: RegisteredWorkspace,
    prepared: Awaited<ReturnType<Coding['prepare']>>,
    supervisor: Supervisor,
    ctx: RunContext,
    read: typeof prepared.call,
    path: string,
    assignment: Parameters<typeof solutionReaders>[9],
  ) {
    const { plan, selection, settings, library, skill, subagentModel, scene } = prepared;
    const { signal } = ctx;
    const resources = await solutionReaders(
      selection,
      path,
      plan.head,
      // Old plans retain their original write bounds. Read-only context follows the project.
      [WORKTREE],
      read,
      this.env.query,
      signal,
      scene,
      plan.sections,
      assignment,
    );
    if (resources.revision !== library) return stalePlan();
    const executor = supervisor.promptExecutor(
      this.env.skills,
      {
        [scene]: {
          readers: resources.readers.map((r) => r.name),
          tools: [],
          skills: skill ? [skill] : [],
        },
      },
      settings,
    );
    let tokens: number | null = 0;

    const result = await executor
      .run(
        scene,
        { index: resources.index, head: plan.head, roots: JSON.stringify([WORKTREE]) },
        {
          label: scene === 'review' ? 'DevDoc · 代码评审' : 'DevDoc · 自动编码',
          workspace: w,
          signal,
          executionMs: ctx.deadlineMs - Date.now(),
          deadlineMs: ctx.deadlineMs,
          access: { ...isolatedAccess, skills: !!skill },
          selection: subagentModel,
          requireSkill: !!skill,
          documents: resources.docs,
          requireDocumentRead: true,
          includeIndex: true,
          readers: resources.readers.slice(1),
          onUsage: (n) => {
            tokens = n === undefined || tokens === null ? null : tokens + n;
          },
          report: ({ phase }) => {
            if (phase === 'starting' || phase === 'cleaning') ctx.onActivity?.(phase);
            else if (phase === 'waiting') ctx.onActivity?.('executing');
          },
        },
      )
      .catch((cause: unknown) => {
        if (
          scene === 'review' &&
          cause instanceof AppError &&
          cause.code === agentErrors.scope &&
          resources.missingInputs()
        ) {
          throw new AppError(runErrors.reviewIncomplete);
        }
        throw cause;
      });
    signal.throwIfAborted();
    if (!resources.complete() || !resources.evidence.length)
      throw new AppError(scene === 'review' ? runErrors.reviewIncomplete : runErrors.codingMissing);

    await resources.verifyFiles(signal);
    return { result, resources, tokens: tokens || null };
  }
  async execute(
    w: RegisteredWorkspace,
    reference: string,
    ctx: RunContext,
    supervisor: Supervisor,
  ): Promise<Receipt> {
    const [ref, id] = reference.split('.');
    const grant = this.running.get(ref),
      scope = scopeOf(w);
    if (!grant || grant.scope !== scope || grant.expires <= Date.now()) return deny();
    const { signal } = ctx,
      { target, location } = grant;
    const state = await this.read(scope, target, signal);
    if (!state || state.job.terminal || state.data.order[state.data.steps.length] !== id)
      return stalePlan();
    const { spec, steps } = state.data;
    const input = { ...spec, paths: Object.keys(spec.files) };
    const refresh = async () => {
      const prepared = await this.prepare(w, location, target, input, signal, supervisor);
      if (
        prepared.spec.policy !== spec.policy ||
        JSON.stringify(prepared.spec.files) !== JSON.stringify(spec.files)
      )
        return stalePlan();
      return prepared;
    };
    const current = await refresh();
    const { plan, call } = current;
    const task = plan.tasks.find((t) => t.id === id) ?? stalePlan();
    const path = [location.expectedProjectPath, location.directory, location.path]
      .filter(Boolean)
      .join('/');
    const read = overlay(call, state);
    const files = stepFiles(
      spec.files,
      plan.tasks
        .filter((t) => state.data.order.includes(t.id))
        .map((t) => ({ id: t.id, paths: t.sources.map((n) => plan.evidence[n - 1].path) })),
      task.id,
    );
    if (!Object.keys(files).length) throw new AppError(runErrors.codingScope);
    const last = state.data.order.at(-1) === task.id;
    const assignment = {
      batch: last ? plan.batch : [],
      suspects: last ? plan.suspects : [],
      ...taskAssignment(state, plan, task, files),
      predecessors: steps.map((s) => ({ task: s.task, paths: s.paths })),
    };
    try {
      const { result, resources, tokens } = await this.invoke(
        w,
        current,
        supervisor,
        ctx,
        read,
        path,
        {
          path: taskPath,
          body: JSON.stringify(assignment),
          focus: [...task.codes, ...assignment.batch, ...assignment.suspects.map((s) => s.code)],
          supplemental: last ? plan.supplemental : [],
        },
      );
      const changes = await proposal(
        result.content,
        state,
        read,
        plan.head,
        [WORKTREE],
        resources.evidence,
        signal,
        files,
      );
      checkGroups(changes.groups, resources, changes.files, changes.sources);
      // Revalidate the project index together with the model, granted paths and saved inputs.
      await refresh();
      const candidate = JSON.stringify({
        ...changes,
        selection: current.selection.selected,
        reference,
        task: id,
        parent: steps.at(-1)?.digest ?? null,
        codes: resources.codes(),
        tokens: tokens || null,
      });
      if (
        Buffer.byteLength(candidate) > CHANGE_BYTES ||
        Buffer.byteLength(JSON.stringify(candidate)) > 480 * 1024
      )
        throw new AppError(runErrors.outputLimit);
      return {
        cleanup: 'confirmed',
        outcome: { kind: 'completed', candidate },
        afterCommit: steps.length + 1 === state.data.order.length ? grant.afterCommit : undefined,
      };
    } catch (e) {
      if (e instanceof AppError && e.code === agentErrors.cleanup)
        return { cleanup: 'unknown', outcome: { kind: 'failed', code: e.code } };
      throw e;
    }
  }
}
