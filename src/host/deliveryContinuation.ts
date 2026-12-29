/** Each continuation is held by one owner and consumed only after its predecessor committed. */
import { parseSolutionPage, type SolutionTarget } from '../shared/solution';
import { parsePlanPage, ruleGaps } from '../shared/taskPlan';
import { parsePreview, FILE_LIMIT } from '../shared/coding';
import { parseReviewPreview, parseReview, isOpen, REVIEW_LIMIT } from '../shared/codeReview';
import { automaticStages, type AutomaticStage, type DeliveryPage } from '../shared/delivery';
import { needsRuleReview } from '../shared/applicableRules';
import { record as commandRecord } from '../shared/workspace';
import { applicableRules } from './applicableRules';
import type { Environment, Solutions } from './solution';
import { stalePlan } from './taskPlanning';
import type { Supervisor } from './execution/supervisor';
import type { AfterCommit } from './execution/runner';
import type { RegisteredWorkspace } from './contracts';

export interface Progression {
  selection?: import('../shared/agentModels').AgentModel;
  policy: string;
  through: AutomaticStage;
  expires: number;
  receiver: string;
  /** Recheck the current grant before each operation with a durable effect. */
  check: () => void;
  read: (signal: AbortSignal) => Promise<DeliveryPage>;
  failed: (cause: unknown) => void;
  next: (signal: AbortSignal, revision: string) => Promise<void>;
}

export function continueDelivery(
  env: Environment,
  solutions: Solutions,
  w: RegisteredWorkspace,
  target: SolutionTarget,
  identity: string,
  supervisor: Supervisor,
  grant: Progression,
  step: 'solution' | 'plan',
): AfterCommit {
  const allows = (stage: AutomaticStage) =>
    automaticStages.indexOf(grant.through) >= automaticStages.indexOf(stage);
  const run =
    (action: (id: string, signal: AbortSignal) => Promise<void>): AfterCommit =>
    async (id, parent) => {
      try {
        grant.check();
        const signal = AbortSignal.any([
          parent,
          AbortSignal.timeout(Math.max(1, grant.expires - Date.now())),
        ]);
        await action(id, signal);
      } catch (cause) {
        if (!parent.aborted) grant.failed(cause);
      }
    };
  async function requireState(signal: AbortSignal, next: DeliveryPage['state']['next']) {
    const page = await grant.read(signal);
    grant.check();
    signal.throwIfAborted();
    if (!page.ready || page.state.next !== next) stalePlan();
    return page;
  }
  async function authorize(signal: AbortSignal, backend: string, stage: 'select' | 'coding') {
    if (backend !== grant.receiver) stalePlan();
    await requireState(signal, stage);
  }
  const permission = {
    check: grant.check,
    expires: grant.expires,
    policy: grant.policy,
    selection: grant.selection,
  };
  const { coding } = solutions;
  // A repair creates a new candidate and must go through the same full review again.
  const review = (batch: string, version: number, assessed: boolean): AfterCommit =>
    run(async (id, signal) => {
      const page = await requireState(signal, 'coding');
      const current = page.state.runs[0];
      if (!current || current.id !== batch || current.version !== version) return stalePlan();
      const invoke = (request: Parameters<typeof coding.review.operate>[3]) =>
        coding.review.operate(w, target, identity, request, signal, supervisor);
      const view = parseReview(await invoke({ action: 'view', run: batch, version: 0 }));
      const { data } = view;
      if (data.latest !== version || data.version !== version) return stalePlan();
      if (assessed && view.job?.id !== id) return stalePlan();
      if (!assessed && version > 1) {
        // A repair job belongs to its input version, not the newly generated one.
        const prior = parseReview(
          await invoke({ action: 'view', run: batch, version: version - 1 }),
        );
        if (
          prior.job?.id !== id ||
          prior.job.status !== 'succeeded' ||
          !prior.data.issue ||
          prior.data.issue !== data.page.repair?.issue
        )
          return stalePlan();
      }
      const open = data.page.threads.filter(isOpen);
      if (open.some((t) => t.manual || t.finding.level === 'question')) return;
      let issue = 0;
      if (assessed) {
        if (data.rounds !== REVIEW_LIMIT || !allows('repair') || version >= 3) return;
        const i = data.page.threads.findIndex(
          (t) => isOpen(t) && !t.manual && t.finding.level === 'block',
        );
        if (i < 0) return;
        issue = i + 1;
      } else if (data.rounds !== 0) return stalePlan();
      const selection = { run: batch, issue, stamp: data.stamp };
      const preview = parseReviewPreview(await invoke({ ...selection, action: 'preview' }));
      await invoke({
        ...selection,
        action: 'authorized',
        ticket: preview.ticket,
        key: 'flow:' + page.state.revision + ':' + batch + ':' + version + ':' + issue,
        expires: grant.expires,
        authorize: (backend) => authorize(signal, backend, 'coding'),
        afterCommit: review(batch, issue ? version + 1 : version, !issue),
      });
    });

  return run(async (id, signal) => {
    if (step === 'solution') {
      if (!allows('adopt')) return;
      const common = { ...target, operation: 'solution' as const };
      const page = parseSolutionPage(
        await solutions.operate(w, { ...common, action: 'inspect' }, signal, supervisor),
      );
      if (
        !page.candidate ||
        page.job?.id !== id ||
        page.candidate.questions.length ||
        page.design.trim()
      )
        return;
      await requireState(signal, 'solutionDecision');
      await solutions.operate(
        w,
        {
          ...common,
          action: 'adopt',
          id,
          answers: [],
          sections: page.candidate.sections.map((s) => s.body),
        },
        signal,
        supervisor,
        permission,
      );
      const after = await grant.read(signal);
      if (!after.hasDesign || !after.compatible) return stalePlan();
      const rules = await applicableRules(
        {
          workspace: w,
          supervisor,
          skills: env.skills,
          selection: grant.selection,
          queryStandards: (cmd, s) => env.query(cmd, s ?? signal),
          check: grant.check,
          request: (input, s) => env.request(commandRecord(input), s),
          prompts: env.config.prompts,
          signal,
          executionMs: grant.expires - Date.now(),
        },
        { ...target, operation: 'applicableRules', action: 'auto' },
      );
      if (!needsRuleReview(rules) && rules.verification === 'verified' && rules.basis?.revision)
        await grant.next(signal, rules.basis.revision);
      return;
    }
    if (!allows('confirm')) return;
    const common = { ...target, operation: 'taskPlan' as const };
    const inspect = async () =>
      parsePlanPage(
        await solutions.operate(w, { ...common, action: 'inspect' }, signal, supervisor),
      );
    const { state, baseline } = await inspect();
    const plan = state.record;
    if (
      !plan ||
      state.revision !== 1 ||
      plan.base !== 0 ||
      state.candidate ||
      state.confirmed !== null ||
      state.job?.id !== id ||
      plan.suspects.length ||
      plan.tasks.some((task) => task.coordination.trim()) ||
      ruleGaps(plan).length
    )
      return;
    await requireState(signal, 'confirm');
    await solutions.operate(
      w,
      { ...common, action: 'confirm', revision: state.revision, version: baseline.version },
      signal,
      supervisor,
      permission,
    );
    if (!allows('code')) return;
    const frozen = await inspect();
    const record = frozen.state.record;
    if (
      !frozen.state.confirmed ||
      frozen.state.job?.id !== id ||
      !record ||
      record.reference !== plan.reference ||
      JSON.stringify(record.tasks) !== JSON.stringify(plan.tasks)
    )
      return stalePlan();
    // Only exact files previously read and cited by the frozen tasks are writable.
    if (record.tasks.some((task) => !task.sources.length)) return;
    const paths = [
      ...new Set(
        record.tasks.flatMap((task) => task.sources.map((n) => record.evidence[n - 1].path)),
      ),
    ];
    if (!paths.length || paths.length > FILE_LIMIT) return;
    const page = await requireState(signal, 'select');
    if (page.state.runs.length || page.state.drafts.length) return;
    const selection = {
      selected: record.tasks.map((t) => t.id),
      paths,
      revision: frozen.state.revision,
      version: baseline.version,
      resume: null,
    };
    const preview = parsePreview(
      await coding.operate(
        w,
        target,
        identity,
        { ...target, operation: 'coding', action: 'preview', ...selection },
        signal,
        supervisor,
      ),
    );
    await coding.operate(
      w,
      target,
      identity,
      {
        ...selection,
        action: 'authorized',
        ticket: preview.ticket,
        key: 'flow:' + page.state.revision + ':' + id + ':code',
        expires: grant.expires,
        authorize: (backend) => authorize(signal, backend, 'select'),
        afterCommit: allows('review')
          ? (batch, signal) => review(batch, 1, false)(batch, signal)
          : undefined,
      },
      signal,
      supervisor,
    );
  });
}
