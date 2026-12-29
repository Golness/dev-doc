import { AppError } from '../../shared/errors';
import { isolatedAccess } from '../execution/access';
import { agentErrors, runErrors } from '../../shared/errors/agent';
import type { RegisteredWorkspace } from '../contracts';
import type { WorkspaceParents } from '../execution/parents';
import {
  withinCallBudget,
  type AgentRunner,
  type ApprovedCall,
  type CallExecutor,
  type Owner,
  type Receipt,
  type RunContext,
} from '../execution/runner';
import { startChecked, type Services } from '../execution/activation';
import type { DelegationProvider } from '../../shared/delegation';
import type { HostConfig } from '../../shared/settings';
import { probeReply } from '../execution/probeText';
import { acceptsOfficial, type OfficialScope } from './officialCodex';
import { DelegationCatalog } from './providers';
import { validateOutbound, permitsSession, type DelegationGrant } from './policy';
import { scopedActivation } from './session';
import { scopedBridge, supportsRequirements, type DelegationRequirement } from './capabilities';
import { prepareDelegationPrompt, diagnosticPrompt, type DelegationTemplate } from './prompt';

/** Low-level Host-approved text only. Never pass browser or document input through this type. */
export interface DelegationCall {
  provider: DelegationProvider;
  label: string;
  prompt: string;
  captureErrors?: boolean;
}

interface SessionInputs extends Pick<ApprovedCall, 'readers' | 'onUsage' | 'selection' | 'access'> {
  tools?: readonly import('../execution/tools').TaskTool[];
  grant: DelegationGrant;
  skills?: Pick<import('../execution/skills').PromptSkills, 'prepare'>;
}

/** External activations share the supervisor's pool, parent leases and shutdown. */
export class Delegations {
  private readonly catalog: DelegationCatalog;
  constructor(
    private readonly ctx: Services,
    private readonly parents: WorkspaceParents,
    private readonly runner: AgentRunner,
    config: Pick<HostConfig, 'delegationBackends'>,
    private readonly models: import('../execution/models').AgentModels,
  ) {
    this.catalog = new DelegationCatalog(ctx, config);
  }

  attachOfficial(scope: OfficialScope) {
    this.catalog.attach(scope);
  }
  providers() {
    return this.catalog.list();
  }

  supports(provider: DelegationProvider, requirements: readonly DelegationRequirement[]) {
    if (!this.catalog.allows(provider)) return false;
    const selected = this.catalog.inspect(provider);
    return (
      selected.status === 'available' &&
      supportsRequirements(
        requirements,
        !!(scopedBridge(selected.provider) || this.catalog.official(provider)),
        selected.provider.capabilities.agentOptions,
      )
    );
  }

  /** Same contract as the local executor. Only Host code may grant tools or instructions. */
  scoped(provider: DelegationProvider, grant: DelegationGrant): CallExecutor {
    const allowed = {
      readers: [...grant.readers],
      tools: [...(grant.tools ?? [])],
      skill: grant.skill,
      allowModelSelection: grant.allowModelSelection,
    };
    return {
      runOnce: async (workspace, call, context) => {
        const { id, path, title, sessionIds } = workspace;
        const { label, prompt, captureErrors } = call;
        const failure = validateOutbound(
          path,
          { provider, label, prompt, captureErrors },
          this.catalog,
        );
        if (failure || !permitsSession(allowed, call))
          return {
            outcome: { kind: 'failed', code: failure ?? runErrors.policyDenied },
            cleanup: 'confirmed',
          };
        return this.runner.runOnce(
          this.owner({ id, path, title, sessionIds }, provider, allowed),
          call.skillSetup ? { ...call, skill: undefined, requireSkill: false } : call,
          context,
        );
      },
    };
  }

  async runOnce(
    workspace: RegisteredWorkspace,
    call: DelegationCall,
    context: RunContext,
    access?: ApprovedCall['access'],
  ): Promise<Receipt> {
    // DSH workspace fields are getters. Pin the authorized directory for this activation.
    const { id, path, title, sessionIds } = workspace;
    const failure = validateOutbound(path, call, this.catalog);
    if (failure) return { outcome: { kind: 'failed', code: failure }, cleanup: 'confirmed' };
    const { provider, label, prompt, captureErrors } = call;
    return this.runner.runOnce(
      this.owner({ id, path, title, sessionIds }, provider),
      { label, prompt, captureErrors, tools: [], access },
      context,
    );
  }

  /** Only Host-defined templates can select outbound fields. */
  async runPrompt<K extends string>(
    workspace: RegisteredWorkspace,
    provider: DelegationProvider,
    template: DelegationTemplate<K>,
    values: Record<K, string>,
    context: RunContext,
    bindings?: SessionInputs,
  ): Promise<Receipt> {
    const prepared = prepareDelegationPrompt(template, values, !!bindings);
    if (!prepared.ok)
      return { outcome: { kind: 'failed', code: prepared.code }, cleanup: 'confirmed' };
    if (!bindings) return this.runOnce(workspace, { provider, ...prepared.call }, context);
    const { requires } = template;
    const { grant, readers, skills, onUsage, tools = [], selection } = bindings;
    const skill = grant.skill;
    if (
      !requires.includes('toolGuard') ||
      requires.includes('readers') !== !!readers?.length ||
      requires.includes('tools') !== !!tools.length ||
      requires.includes('agentOptions') !== !!selection ||
      requires.includes('skill') !== !!skill ||
      (skill && !skills) ||
      !this.supports(provider, requires)
    )
      return { outcome: { kind: 'failed', code: runErrors.policyDenied }, cleanup: 'confirmed' };
    const executor = this.scoped(provider, grant);
    const task =
      skill && skills
        ? await skills.prepare(
            workspace.path,
            { prompt: prepared.call.prompt, skill },
            context.signal,
            true,
          )
        : { prompt: prepared.call.prompt };
    return executor.runOnce(
      workspace,
      {
        ...prepared.call,
        ...task,
        tools,
        requireSkill: !!skill,
        readers,
        onUsage,
        selection,
        access: bindings.access,
      },
      context,
    );
  }

  async probe(workspace: RegisteredWorkspace, provider: DelegationProvider, context: RunContext) {
    const start = performance.now();
    const prepared = prepareDelegationPrompt(diagnosticPrompt, {}, false);
    if (!prepared.ok) throw new AppError(prepared.code, 403);
    const receipt = await this.runOnce(
      workspace,
      { provider, ...prepared.call },
      { ...context, deadlineMs: Math.min(context.deadlineMs, Date.now() + this.runner.probeMs) },
      isolatedAccess,
    );
    const elapsedMs = Math.round(performance.now() - start);
    const { outcome } = receipt;
    if (outcome.kind !== 'completed') return { provider, elapsedMs, ...receipt, outcome };
    return {
      provider,
      elapsedMs,
      cleanup: receipt.cleanup,
      outcome: { kind: 'completed' as const, reply: probeReply(outcome.candidate) },
    };
  }

  private owner(
    workspace: RegisteredWorkspace,
    provider: DelegationProvider,
    scoped?: DelegationGrant,
  ): Owner {
    const { ctx, parents, catalog, models } = this;
    return {
      reserve(call, signal, invalidate, onModel) {
        if (!catalog.allows(provider)) throw new AppError(runErrors.policyDenied, 403);
        const selected = catalog.inspect(provider);
        if (selected.status === 'missing') throw new AppError(agentErrors.unavailable, 503);
        if (selected.status === 'incompatible') throw new AppError(runErrors.policyDenied, 403);
        const adapter = scopedBridge(selected.provider);
        const official = adapter ? undefined : catalog.official(provider);
        // Dedicated providers also require a single-use handoff for a tool-free probe.
        const bridge = scoped || adapter?.requiresSession ? adapter : undefined;
        if (
          call.task &&
          ((!official && !bridge?.taskEnvironment) || call.task.name !== scoped?.skill)
        )
          throw new AppError(runErrors.policyDenied, 403);
        const diagnostic =
          !scoped &&
          call.label === diagnosticPrompt.label &&
          call.prompt === diagnosticPrompt.template;
        if (
          (call.access && bridge?.supportsAccess && !bridge.supportsAccess(call.access)) ||
          (official &&
            (call.selection || call.skill || !acceptsOfficial(call.access ?? {}, diagnostic)))
        )
          throw new AppError(runErrors.policyDenied, 403);
        if (
          scoped &&
          !official &&
          (!bridge || (call.selection && !selected.provider.capabilities.agentOptions))
        )
          throw new AppError(runErrors.policyDenied, 403);
        const request = {
          provider,
          delivery: 'caller' as const,
          cwd: workspace.path,
          label: call.label,
          prompt: [{ type: 'text' as const, text: call.prompt }],
        };
        if (!withinCallBudget(request)) throw new AppError(runErrors.invalidCall);
        return parents.withParent(workspace, signal, invalidate, (parent) => {
          const spec = { ...request, parent, signal };
          const allowed = () => catalog.allows(provider);
          let session: ReturnType<typeof scopedActivation> | undefined;
          let started = false;
          return {
            async start() {
              const agentOptions = call.selection && (await models.options(signal, call.selection));
              signal.throwIfAborted();
              if (!allowed()) throw new AppError(runErrors.policyDenied, 403);
              if (
                ctx.subagents.getProvider(provider) !== selected.provider ||
                (official && !official.current()) ||
                (bridge && scopedBridge(selected.provider) !== bridge)
              )
                throw new AppError(runErrors.providerChanged, 409);
              const binding = official ?? bridge;
              if (binding)
                session = scopedActivation(
                  ctx,
                  workspace,
                  selected.provider,
                  binding,
                  agentOptions ? { ...spec, agentOptions } : spec,
                  call,
                  allowed,
                  onModel,
                );
              const activation = await (session
                ? session.start(signal)
                : startChecked(ctx, workspace, selected.provider, spec));
              started = true;
              return activation;
            },
            verify: (child) =>
              session
                ? session.verify(child)
                : !!child.childId && child.childId !== parent.session.id,
            skillConfirmed: () => session?.skillConfirmed?.() === true,
            async dispose() {
              await session?.dispose();
              if (!allowed()) invalidate(runErrors.policyDenied);
              if (
                started &&
                (bridge || official) &&
                (ctx.subagents.getProvider(provider) !== selected.provider ||
                  (official ? !official.current() : scopedBridge(selected.provider) !== bridge))
              )
                invalidate();
            },
          };
        });
      },
    };
  }
}
