import { TaskTools } from '../execution/tools';
import { ReasoningLoop } from './reasoningLoop';
import { nativeDenied } from '../execution/access';
import { taskTools } from '../execution/resources';
import { agentDiagnostics } from '../execution/errors';
import { agentErrors, runErrors } from '../../shared/errors/agent';
import { AppError } from '../../shared/errors';
import { diagnostic } from '../execution/diagnostic';
import type { AgentModels } from '../execution/models';
import { randomUUID } from 'node:crypto';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { SessionId } from '../../shared/dsh-identity';
import type { RegisteredWorkspace } from '../contracts';
import { reportModel, reportUsage, type Owner } from '../execution/runner';
import {
  ownsParent,
  startChecked,
  type Agent,
  type Dispose,
  type Provider,
  type Services,
} from '../execution/activation';

export function resolveOwner(
  ctx: Services,
  workspace: RegisteredWorkspace,
  parent: Agent,
  models: AgentModels,
  provider: NonNullable<Provider>,
): Owner {
  const id = parent.session.id;
  const current = () => ownsParent(ctx, workspace, parent);
  return {
    reserve(call, signal, invalidate, onModel) {
      if (!current()) throw new AppError(agentErrors.scope, 403);
      const childId = brandString<SessionId>(randomUUID());
      const allow = call.tools.filter((item): item is string => typeof item === 'string');
      const access = call.access ?? {};
      const native = call.nativeScope;
      const denied = (name: string) =>
        nativeDenied(access, name) || (!!native && !native.names.includes(name));
      const inherit = access.nativeTools !== false;
      const shell = inherit && (!denied('pwsh') || !denied('bash'));
      // DSH exposes per-agent tool guards, but no per-agent switches for host services.
      if (
        inherit &&
        [
          access.approvals,
          access.plugins,
          access.hooks,
          access.memory,
          access.projectInstructions,
        ].includes(false)
      )
        throw new AppError(runErrors.policyDenied, 403);
      let release: Dispose | undefined;
      let tools: TaskTools | undefined;
      let installed = false;
      let skillConfirmed = false;
      let detail: string | undefined;
      const listen = ctx.on(
        'agent/created',
        ({ agent, source }) => {
          if (agent.session.id !== childId) return;
          signal.throwIfAborted();
          if (
            source !== 'startup' ||
            agent.session.header.parentSession !== id ||
            ctx.agents.get(childId) !== agent ||
            !current() ||
            release
          )
            throw new AppError(agentErrors.scope, 403);
          // A PTC root exposes only run_code. Its bindings cannot prove a scoped allowlist.
          let visible: ReturnType<Services['tools']['getAll']>;
          try {
            visible = ctx.tools.getAll(agent);
          } catch (cause) {
            invalidate(runErrors.policyDenied);
            throw new AppError(runErrors.policyDenied, 403, { cause });
          }
          if (
            visible.some((tool) => tool.name === 'run_code') &&
            (!inherit || call.access || native || call.tools.length || call.readers?.length)
          ) {
            invalidate(runErrors.policyDenied);
            throw new AppError(runErrors.policyDenied, 403);
          }
          const approved = new Map<string, object>();
          for (const name of allow) {
            const tool = ctx.tools.get(name, agent);
            if (!tool || name === 'run_code') throw new AppError(agentDiagnostics.missingTool);
            approved.set(name, tool);
          }
          const skill = call.skill && ctx.tools.get('skill', agent) ? call.skill : undefined;
          if (native && (!skill || !agent.inject || !agent.ctx.on))
            throw new AppError(agentErrors.skillUnavailable, 409);
          const pinned = new Map(native?.names.map((name) => [name, ctx.tools.get(name, agent)]));
          const ownsTool = (name: string, definition?: object) =>
            !!definition &&
            definition === pinned.get(name) &&
            definition === ctx.tools.get(name, agent);
          release = agent.ctx.effect(function* () {
            call.task?.report('prepared');
            if (call.task?.needsShell && shell) yield call.task.bind(agent);
            if (!inherit) yield agent.ctx.tools.restrict({ allow });
            else if (call.access) {
              const deny = visible.map((tool) => tool.name).filter(denied);
              if (deny.length) yield agent.ctx.tools.restrict({ deny });
            }
            tools = new TaskTools(
              taskTools(call),
              agent,
              () => current() && ctx.agents.get(childId) === agent,
              signal,
            );
            for (const tool of tools.list()) {
              if (
                !agent.ctx.tools.register ||
                approved.has(tool.name) ||
                (inherit && ctx.tools.get(tool.name, agent))
              )
                throw new AppError(agentDiagnostics.missingTool);
              yield agent.ctx.tools.register(tool);
              approved.set(tool.name, tool);
            }
            yield agent.ctx.tools.guard((exec) => {
              if (exec.agent !== agent) return undefined;
              if (signal.aborted || !current() || ctx.agents.get(childId) !== agent)
                return agentDiagnostics.toolDenied;
              if (call.task && !call.task.accepts(exec.name, exec.arguments))
                return agentDiagnostics.toolDenied;
              const tool = approved.get(exec.name);
              if (inherit && (!tool || allow.includes(exec.name)) && denied(exec.name))
                return agentDiagnostics.toolDenied;
              if (native && !tool) {
                if (
                  exec.host !== undefined ||
                  !skillConfirmed ||
                  !native.ready() ||
                  !ownsTool(exec.name, exec.definition) ||
                  ctx.agents.get(childId) !== agent
                )
                  return agentDiagnostics.toolDenied;
                const args = exec.arguments;
                if (
                  exec.name === 'skill' &&
                  (!args ||
                    typeof args !== 'object' ||
                    !('name' in args) ||
                    !native.skills.includes(String(args.name)))
                )
                  return agentDiagnostics.toolDenied;
                if (
                  args &&
                  typeof args === 'object' &&
                  'run_in_background' in args &&
                  args.run_in_background
                )
                  return agentDiagnostics.toolDenied;
              }
              if (inherit && !tool) return undefined;
              if (
                !tool ||
                exec.host !== undefined ||
                exec.definition !== tool ||
                ctx.tools.get(exec.name, agent) !== tool
              )
                return agentDiagnostics.toolDenied;
              return undefined;
            });
            if (native && agent.ctx.on) {
              yield agent.ctx.on('tools/result', (exec, result) => {
                if (
                  exec.agent !== agent ||
                  signal.aborted ||
                  !current() ||
                  !skillConfirmed ||
                  result.isError ||
                  exec.host !== undefined ||
                  !ownsTool(exec.name, exec.definition) ||
                  ctx.agents.get(childId) !== agent
                )
                  return;
                // A successful tool invocation can still represent a failed or promoted process.
                if (exec.name !== 'bash' && exec.name !== 'pwsh') return;
                const value = result.value;
                if (
                  !value ||
                  typeof value !== 'object' ||
                  !('kind' in value) ||
                  value.kind !== 'foreground' ||
                  !('exitCode' in value) ||
                  value.exitCode !== 0 ||
                  !('aborted' in value) ||
                  value.aborted !== false ||
                  !('timedOut' in value) ||
                  value.timedOut !== false ||
                  !('stdout' in value)
                )
                  return;
                const out = value.stdout;
                if (out && typeof out === 'object' && 'text' in out && typeof out.text === 'string')
                  native.observe(exec.name, out.text);
              });
            }
            if (agent.ctx.on) {
              // Guard every local activation, even without a progress subscriber.
              let loop: ReasoningLoop | undefined;
              yield agent.ctx.on('agent/assistant-stream', (event) => {
                if (event.agent !== agent || signal.aborted) return;
                const { type, chunk } = event.frame;
                if (type === 'chunk' && chunk?.type === 'reasoning-delta') {
                  if (typeof chunk.text !== 'string' || !chunk.text) return;
                  loop ??= new ReasoningLoop();
                  if (loop.push(chunk.text)) return invalidate(runErrors.reasoningLoop);
                  reportModel(onModel, 'thinking', chunk.text.length);
                  return;
                }
                if (loop?.finish()) return invalidate(runErrors.reasoningLoop);
                loop = undefined;
                if (type === 'start') reportModel(onModel, 'waiting', 0);
                if (
                  type === 'chunk' &&
                  chunk?.type === 'text-delta' &&
                  typeof chunk.text === 'string' &&
                  chunk.text
                )
                  reportModel(onModel, 'generating', chunk.text.length);
              });
            }
            // DSH only returns stopReason on local activation. The child owns the original failure.
            if ((call.captureErrors || call.onUsage) && agent.ctx.on) {
              if (call.captureErrors)
                yield agent.ctx.on('agent/error', (event) => {
                  if (event.agent === agent && !signal.aborted) detail ??= diagnostic(event.error);
                });
              yield agent.ctx.on('session/event', (session, event) => {
                if (session !== agent.session || signal.aborted) return;
                if (event.type === 'assistant/message')
                  reportUsage(call.onUsage, event.data?.usage?.totalTokens);
                if (!call.captureErrors) return;
                if (event.type === 'turn/start') detail = undefined;
                if (event.type !== 'turn/end') return;
                const reason = event.data?.reason;
                detail =
                  reason?.kind === 'error' ? (diagnostic(reason.error) ?? detail) : undefined;
              });
            }
            if (skill && agent.inject && agent.ctx.on) {
              yield agent.ctx.on('session/event', (session, event) => {
                if (session !== agent.session || event.type !== 'user/message') return;
                const source = event.data?.source;
                if (
                  source?.kind === 'skill-invocation' &&
                  source.name === skill.source.name &&
                  source.form === 'instructions'
                )
                  skillConfirmed = true;
              });
              try {
                agent.inject(skill);
              } catch {
                if (native) throw new AppError(agentErrors.skillUnavailable, 409);
                // An optional skill may fail without cancelling the original task.
                signal.throwIfAborted();
              }
            }
            installed = true;
          }, 'dev-doc: child tool policy');
        },
        { global: true },
      );
      return {
        subagent: { parentSessionId: id, childSessionId: childId, mode: 'continuable' },
        start: async (signal) => {
          signal.throwIfAborted();
          const agentOptions = await models.options(signal, call.selection);
          return startChecked(ctx, workspace, provider, {
            agentOptions,
            provider: 'spawn',
            delivery: 'caller',
            childId,
            parent,
            cwd: workspace.path,
            label: call.label,
            prompt: [
              { type: 'text', text: (shell ? (call.task?.instructions ?? '') : '') + call.prompt },
            ],
            signal,
          });
        },
        failureDetail: () => detail,
        skillConfirmed: () => skillConfirmed,
        verify: (child) => installed && child.childId === childId,
        async dispose() {
          try {
            await listen();
          } finally {
            try {
              await release?.();
            } finally {
              await tools?.close();
            }
          }
        },
      };
    },
  };
}
