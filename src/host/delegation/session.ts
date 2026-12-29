import { AppError } from '../../shared/errors';
import { agentErrors, runErrors } from '../../shared/errors/agent';
import type { RegisteredWorkspace } from '../contracts';
import {
  ownsParent,
  startChecked,
  type ActivationSpec,
  type Provider,
  type Services,
} from '../execution/activation';
import { TaskTools } from '../execution/tools';
import { taskTools } from '../execution/resources';
import {
  reportModel,
  reportUsage,
  withinCallBudget,
  type PreparedCall,
  type Isolation,
  type ModelObserver,
} from '../execution/runner';
import { officialActivation, type OfficialBinding } from './officialCodex';
import type { DelegationBridge, DelegationSession } from './bridge';

/** The adapter may prepare its own process once. The runner owns cleanup and native bindings. */
export function scopedActivation(
  ctx: Services,
  workspace: RegisteredWorkspace,
  provider: NonNullable<Provider>,
  bridge: DelegationBridge | OfficialBinding,
  spec: ActivationSpec,
  call: PreparedCall,
  authorized: () => boolean,
  onModel?: ModelObserver,
): Isolation {
  const { signal, parent } = spec;
  const selection = spec.agentOptions && { ...spec.agentOptions };
  const active = () =>
    !signal.aborted &&
    authorized() &&
    ownsParent(ctx, workspace, parent) &&
    ctx.subagents.getProvider(spec.provider) === provider &&
    ('current' in bridge ? bridge.current() : provider.devDoc === bridge);
  const check = () => {
    signal.throwIfAborted();
    if (!active()) throw new AppError(agentErrors.scope, 403);
  };
  const tools = new TaskTools(taskTools(call), {}, active, signal);
  const definitions = tools
    .list()
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  const { skill, task } = call;
  let delivery: ReturnType<NonNullable<PreparedCall['task']>['launch']> | undefined;
  let confirmed = false;
  let accepted = false;
  let published: string | undefined;
  const session: DelegationSession = {
    access: call.access,
    task: task && {
      name: task.name,
      async launch(...args) {
        check();
        if (delivery) throw new AppError(agentErrors.scope, 403);
        delivery = task.launch(...args);
        const prepared = await delivery;
        check();
        confirmed = true;
        return prepared;
      },
    },
    signal,
    tools: definitions,
    readerNames: call.readers?.map((reader) => reader.name),
    skill: skill && structuredClone(skill),
    async invoke(name, input, childSignal = signal) {
      check();
      return tools.invoke(name, input, childSignal);
    },
    confirmSkill(messageId) {
      check();
      if (!skill || messageId !== skill.id) throw new AppError(agentErrors.scope, 403);
      confirmed = true;
    },
    model(phase, characters) {
      if (active()) reportModel(onModel, phase, characters);
    },
    usage(tokens) {
      if (active()) reportUsage(call.onUsage, tokens);
    },
  };
  const official =
    'current' in bridge
      ? officialActivation(bridge, ctx, workspace, spec, session, check)
      : undefined;
  return {
    async start() {
      check();
      const { signal: _signal, parent: _parent, ...data } = spec;
      if (!withinCallBudget({ ...data, tools: definitions, skill }))
        throw new AppError(runErrors.invalidCall);
      if ('current' in bridge && official) return official.start();
      if (!('dispatch' in bridge)) throw new AppError(agentErrors.scope, 403);
      return bridge.dispatch(
        {
          accept(request) {
            check();
            if (
              accepted ||
              request.parent !== parent ||
              request.cwd !== spec.cwd ||
              request.label !== spec.label ||
              request.agentOptions?.provider !== selection?.provider ||
              request.agentOptions?.model !== selection?.model ||
              request.agentOptions?.reasoningEffort !== selection?.reasoningEffort ||
              request.prompt.length !== 1
            )
              throw new AppError(agentErrors.scope, 403);
            const [block] = request.prompt;
            if (
              !block ||
              typeof block !== 'object' ||
              !('type' in block) ||
              block.type !== 'text' ||
              !('text' in block) ||
              block.text !== call.prompt
            )
              throw new AppError(agentErrors.scope, 403);
            accepted = true;
            return session;
          },
          published(id) {
            published = id;
          },
        },
        () => startChecked(ctx, workspace, provider, spec),
      );
    },
    verify(child) {
      if (official) return active() && official.verify(child);
      return (
        accepted &&
        !!published &&
        child.childId === published &&
        published !== parent.session.id &&
        active()
      );
    },
    skillConfirmed: () => confirmed,
    async dispose() {
      await delivery?.catch(() => undefined);
      try {
        await official?.dispose();
      } finally {
        await tools.close();
      }
    },
  };
}
