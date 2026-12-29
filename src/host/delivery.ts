import { createHash } from 'node:crypto';
import { AppError } from '../shared/errors';
import { runErrors } from '../shared/errors/agent';
import { invalid, object, textValue } from '../shared/agentValues';
import { parseDeliveryState, parseBatchHistory, type DeliveryCommand } from '../shared/delivery';
import type { SolutionTarget } from '../shared/solution';
import type { RegisteredWorkspace } from './contracts';
import { scopeOf } from './execution/parents';
import type { Supervisor } from './execution/supervisor';
import type { Solutions, Environment } from './solution';
import type { AutomaticStage } from '../shared/delivery';
import { continueDelivery } from './deliveryContinuation';
import { standardsVersion } from './solutionReaders';
import { compatibleDesign } from './taskPlanning';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function identity(w: RegisteredWorkspace, t: SolutionTarget) {
  return hash(JSON.stringify([scopeOf(w), t.directory, t.path, t.expectedProjectPath]));
}
interface Grant {
  revision: number;
  selection?: import('../shared/agentModels').AgentModel;
  through: AutomaticStage;
  approved: true;
  receiver: string;
  expires: number;
  version: string;
  policy: string;
  roots: string[];
  verified?: string;
  retry?: 'solution' | 'plan';
  failed: string | null;
}
function stale(): never {
  throw new AppError(runErrors.stalePlan, 409);
}

// Draft-only grants retain their original scope. Later stages require explicit owner delegation.
export class Delivery {
  private readonly grants = new Map<string, Grant>();
  constructor(
    private readonly solutions: Solutions,
    private readonly env: Environment,
    private readonly route: () => { backend: string; policy: string },
  ) {}
  adopted(w: RegisteredWorkspace, t: SolutionTarget, previous: string, current: string) {
    const grant = this.grants.get(identity(w, t));
    if (grant?.version === previous) {
      grant.version = current;
      grant.verified = undefined;
    }
  }
  private async snapshot(
    w: RegisteredWorkspace,
    cmd: DeliveryCommand,
    signal: AbortSignal,
    supervisor?: Supervisor,
  ) {
    if (w.id !== cmd.workspaceId) stale();
    const { directory, path, expectedProjectPath: project, action } = cmd;
    const { baseline, selection, fileVersion } = await this.solutions.inspect(w, cmd, signal);
    let library = '';
    if (action === 'prepareRelease' || (action === 'publish' && baseline.head !== cmd.commit)) {
      library = hash(await standardsVersion(selection, this.env.query, signal));
    }
    const { backend, policy } = this.route();
    const id = identity(w, cmd);
    const facts = {
      version: fileVersion,
      document: selection.documentRevision,
      demand: hash(selection.requirement),
      design: hash(selection.design),
      rules: selection.revision,
      source: hash(JSON.stringify([baseline.branch, baseline.head])),
      policy,
      matched: baseline.matched,
      hasDemand: !!selection.requirement.trim(),
      hasDesign: !!selection.design.trim(),
      compatible: compatibleDesign(selection.design, baseline.head),
      ready: selection.verification === 'verified',
    };
    const stamp = hash(JSON.stringify([id, facts, selection.revision, baseline.roots]));
    if (
      'stamp' in cmd &&
      stamp !== cmd.stamp &&
      !(cmd.action === 'publish' && baseline.head === cmd.commit)
    )
      stale();
    const change =
      action === 'publish'
        ? { action, library, commit: cmd.commit, approved: cmd.approved, checks: cmd.checks }
        : action === 'prepareRelease'
          ? { action, library, run: cmd.run, version: cmd.version }
          : action === 'draft'
            ? { action, selected: cmd.selected, plan: cmd.plan }
            : action === 'drop'
              ? { action, id: cmd.id }
              : action === 'history'
                ? { action, run: cmd.run, version: cmd.version }
                : action === 'auto' && cmd.through
                  ? { action, through: cmd.through }
                  : { action };
    let receiver = backend;
    let selectionModel: Grant['selection'];
    if (action === 'auto') {
      if (cmd.through && cmd.through !== 'draft' && !this.env.config.delegationProvider) {
        if (!supervisor) stale();
        const model = await supervisor.resolveModel(signal, this.env.config.subagentModel);
        receiver = 'DSH / ' + model.provider + ' / ' + model.model;
        selectionModel = model;
      }
      if (
        !cmd.approved ||
        cmd.backend !== backend ||
        !cmd.roots.length ||
        cmd.roots.some((r) => !baseline.roots.includes(r))
      )
        stale();
      for (const [key, g] of this.grants) if (g.expires <= Date.now()) this.grants.delete(key);
      if (this.grants.size >= 256 && !this.grants.has(id)) throw new AppError(runErrors.busy, 429);
    }
    const request = { facts, revision: 'revision' in cmd ? cmd.revision : 0, change };
    const wire = object(
      await this.env.jobs(
        {
          scope: scopeOf(w),
          command: {
            op: 'delivery',
            location: { id: w.id, workspace: w.path, project, directory, path },
            change: JSON.stringify(request),
          },
        },
        signal,
      ),
      'kind data',
    );
    if (wire.kind !== 'delivery') return invalid();
    const data: unknown = JSON.parse(textValue(wire.data, 1024 * 1024));
    if (action === 'history') return { history: parseBatchHistory(data) };
    const state = parseDeliveryState(data);
    if (action === 'auto')
      this.grants.set(id, {
        revision: state.revision,
        // Only a fresh grant made at a failed initial generation can retry it.
        retry:
          state.reason !== 'failed'
            ? undefined
            : state.next === 'solutionDecision' && !facts.hasDesign
              ? 'solution'
              : state.next === 'planDecision' && !state.plan
                ? 'plan'
                : undefined,
        selection: selectionModel,
        version: fileVersion,
        policy,
        roots: [...cmd.roots],
        approved: cmd.approved,
        through: cmd.through ?? 'draft',
        receiver,
        expires: Date.now() + 3600000,
        failed: null,
      });
    if (action === 'step') this.grants.delete(id);
    const grant = this.grants.get(id);
    if (grant && action !== 'inspect' && state.revision > grant.revision)
      grant.revision = state.revision;
    const granted =
      !!grant &&
      grant.revision === state.revision &&
      state.automatic &&
      grant.expires > Date.now() &&
      grant.version === fileVersion &&
      grant.policy === policy &&
      baseline.matched &&
      grant.roots.every((r) => baseline.roots.includes(r));
    const page = {
      state,
      baseline,
      stamp,
      backend,
      ready: state.ready,
      pending: selection.verification === 'pending',
      hasDemand: facts.hasDemand,
      hasDesign: facts.hasDesign,
      compatible: facts.compatible,
      granted,
      failed: granted ? grant.failed : null,
    };
    return { page, selection, fileVersion, grant: granted ? grant : undefined };
  }
  async operate(
    w: RegisteredWorkspace,
    cmd: DeliveryCommand,
    signal: AbortSignal,
    supervisor?: Supervisor,
  ) {
    const result = await this.snapshot(w, cmd, signal, supervisor);
    if (cmd.action === 'publish') {
      const { workspaceId, expectedProjectPath, directory, path } = cmd;
      this.grants.delete(identity(w, cmd));
      return (
        await this.snapshot(
          w,
          {
            operation: 'delivery',
            action: 'inspect',
            workspaceId,
            expectedProjectPath,
            directory,
            path,
          },
          signal,
        )
      ).page;
    }
    return result.page ?? result.history;
  }
  async advance(
    w: RegisteredWorkspace,
    input: SolutionTarget,
    signal: AbortSignal,
    supervisor: Supervisor | undefined,
    verifiedRevision?: string | null,
  ) {
    const { workspaceId, expectedProjectPath, directory, path } = input;
    const target = { workspaceId, expectedProjectPath, directory, path };
    const existing = this.grants.get(identity(w, target));
    if (!existing || existing.expires <= Date.now()) return;
    if (verifiedRevision !== undefined) existing.verified = undefined;
    if (verifiedRevision === null) return;
    try {
      const s = await this.snapshot(
        w,
        { ...target, operation: 'delivery', action: 'inspect' },
        signal,
      );
      if (!s.page || s.grant !== existing || !s.page.ready) return;
      if (verifiedRevision === s.selection.revision) existing.verified = s.selection.revision;
      if (existing.verified !== s.selection.revision) return;
      const { state, backend, baseline } = s.page;
      const retry = existing.retry;
      existing.retry = undefined;
      const action =
        retry && state.reason === 'failed' && state.next === retry + 'Decision'
          ? retry
          : state.next;
      if (action !== 'solution' && action !== 'plan') return;
      const key =
        'flow:' +
        state.revision +
        ':' +
        hash(JSON.stringify([identity(w, target), action, baseline.version]));
      const args = {
        ...target,
        backend,
        approved: existing.approved,
        roots: existing.roots,
        key,
        action: 'generate' as const,
      };
      existing.failed = null;
      const id = identity(w, target);
      const check = () => {
        if (
          this.grants.get(id) !== existing ||
          existing.revision !== state.revision ||
          existing.expires <= Date.now() ||
          existing.policy !== this.route().policy
        )
          stale();
      };
      const afterCommit =
        supervisor && existing.through !== 'draft'
          ? continueDelivery(
              this.env,
              this.solutions,
              w,
              target,
              id,
              supervisor,
              {
                check,
                through: existing.through,
                expires: existing.expires,
                receiver: existing.receiver,
                selection: existing.selection,
                policy: existing.policy,
                failed: (cause) => {
                  if (existing.revision === state.revision)
                    existing.failed = cause instanceof AppError ? cause.code : runErrors.stalePlan;
                },
                read: async (signal) => {
                  check();
                  const current = await this.snapshot(
                    w,
                    { ...target, operation: 'delivery', action: 'inspect' },
                    signal,
                  );
                  if (
                    !current.page ||
                    current.grant !== existing ||
                    current.page.state.paused ||
                    current.page.state.revision !== state.revision
                  )
                    stale();
                  return current.page;
                },
                next: (signal, revision) => this.advance(w, target, signal, supervisor, revision),
              },
              action,
            )
          : undefined;
      await this.solutions.operate(
        w,
        action === 'solution'
          ? { ...args, operation: 'solution', version: baseline.version }
          : { ...args, operation: 'taskPlan', revision: state.plan, version: s.fileVersion },
        signal,
        supervisor,
        {
          expires: existing.expires,
          policy: existing.policy,
          afterCommit,
          check,
          selection: existing.selection,
        },
      );
    } catch (error) {
      // The triggering save/approval has already committed. Report continuation errors separately.
      existing.failed = error instanceof AppError ? error.code : runErrors.stalePlan;
    }
  }
}
