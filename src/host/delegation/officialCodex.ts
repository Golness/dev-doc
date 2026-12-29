import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDelegationProvider } from '../../shared/delegation';
import { AppError } from '../../shared/errors';
import { agentErrors, runErrors } from '../../shared/errors/agent';
import type { RegisteredWorkspace, Subprocess, ProcessHandle } from '../contracts';
import { startChecked, type ActivationSpec, type Services } from '../execution/activation';
import { isolatedAccess, type TaskAccess } from '../execution/access';
import type { Activation } from '../execution/runner';
import type { DelegationSession } from './bridge';
import { environment } from './backends/environment';
import { openTools } from './backends/mcp';
import { disabledServers, overrides } from './codexConfig';
import { diagnosticPrompt } from './prompt';

type Spawn = Omit<Parameters<Subprocess['spawn']>[0], 'stdio'> & {
  stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' };
};
type Plugin = { name: 'subagent-codex'; apply: (...args: never[]) => unknown };
type Fiber = { dispose(): Promise<void> };
interface Entry {
  readonly options: { name?: string; config?: unknown };
  readonly disabled: boolean;
  readonly fiber?: { readonly effectiveConfig?: unknown; readonly state: number };
  readonly moduleNamespace: unknown;
}
export interface OfficialScope {
  loader: { entries(): Iterable<Entry> };
  subprocess: Subprocess;
  isolate(name: 'subprocess'): {
    provide(
      name: 'subprocess',
      service: { spawn(spec: Spawn): ProcessHandle },
    ): () => void | Promise<void>;
    plugin(plugin: Plugin, config: object): Fiber & PromiseLike<Fiber>;
  };
  effect(setup: () => () => void): unknown;
}

function plugin(value: unknown): value is Plugin {
  return (
    !!value &&
    typeof value === 'object' &&
    'name' in value &&
    value.name === 'subagent-codex' &&
    'apply' in value &&
    typeof value.apply === 'function'
  );
}
function config(entry: Entry) {
  const raw = entry.fiber?.effectiveConfig ?? entry.options.config ?? {};
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    ('providerName' in raw && raw.providerName !== 'codex')
  )
    return;
  return raw;
}

// Only the live official Loader entry can supply a module. Never import from the workspace.
export function officialEntry(scope: OfficialScope) {
  // Cordis FiberState.ACTIVE is a const enum with no runtime export.
  const active = 2;
  const entries = [...scope.loader.entries()].filter(
    (e) =>
      e.options.name === '@deepseek-ai/dsh-subagent-codex' &&
      !e.disabled &&
      e.fiber?.state === active &&
      config(e),
  );
  const entry = entries[0];
  if (entries.length !== 1 || !entry || !plugin(entry.moduleNamespace)) return;
  return {
    entry,
    module: entry.moduleNamespace,
    fiber: entry.fiber,
    settings: entry.fiber?.effectiveConfig ?? entry.options.config,
  };
}

type Tools = Awaited<ReturnType<typeof openTools>>;
export function acceptsOfficial(access: TaskAccess, diagnostic: boolean) {
  if (access.nativeTools === false) return diagnostic && access === isolatedAccess;
  return access.reads !== false && !access.denyTools?.length;
}

export type OfficialBinding = {
  scope: OfficialScope;
  module: Plugin;
  settings: object;
  current(): boolean;
};

export function officialActivation(
  binding: OfficialBinding,
  ctx: Services,
  workspace: RegisteredWorkspace,
  spec: ActivationSpec,
  session: DelegationSession,
  check: () => void,
) {
  const owner = new AbortController();
  const signal = AbortSignal.any([session.signal, owner.signal]);
  const runtime = binding.scope;
  const ticket = new AsyncLocalStorage<boolean>();
  const name = 'codex-' + randomUUID();
  let tools: Tools | undefined;
  let fiber: Fiber | undefined;
  let release: (() => void | Promise<void>) | undefined;
  let child: Activation | undefined;
  let spent = false;
  let instance: ReturnType<Services['subagents']['getProvider']>;
  const current = () =>
    !!instance && ctx.subagents.getProvider(name) === instance && binding.current();
  return {
    async start() {
      check();
      const access = session.access ?? {};
      const diagnostic =
        spec.label === diagnosticPrompt.label &&
        spec.prompt[0]?.text === diagnosticPrompt.template &&
        !session.task &&
        !session.tools.length;
      if (
        spec.agentOptions ||
        session.skill ||
        !isDelegationProvider(name) ||
        !acceptsOfficial(access, diagnostic)
      )
        throw new AppError(runErrors.policyDenied, 403);
      const launch = await session.task?.launch(undefined, false);
      check();
      if (session.tools.length) tools = await openTools(session, owner);
      check();
      const cwd = launch?.executionCwd ?? spec.cwd;
      const flags = overrides(access, tools, await disabledServers(binding.settings, signal));
      check();
      const isolated = runtime.isolate('subprocess');
      // Keep per-run secrets out of Loader configs, arguments and model text. Only the exact
      // activation can consume the isolated subprocess service, once.
      release = isolated.provide('subprocess', {
        spawn(request) {
          check();
          signal.throwIfAborted();
          if (
            spent ||
            !current() ||
            !ticket.getStore() ||
            request.cwd !== cwd ||
            !request.argv.includes('app-server')
          )
            throw new AppError(agentErrors.scope, 403);
          spent = true;
          const env = environment(undefined, false);
          Object.assign(env, request.env);
          const clear = new Set(launch?.clear);
          for (const k of Object.keys(env))
            if (clear.has(k.toUpperCase()) || k.toUpperCase() === 'DEVDOC_MCP') env[k] = undefined;
          Object.assign(env, launch?.env, tools?.spec.env);
          return runtime.subprocess.spawn({
            ...request,
            argv: [...request.argv, ...flags],
            env,
            stdio: { ...request.stdio, stderr: { maxBytes: 8192 } },
          });
        },
      });
      const loading = isolated.plugin(binding.module, {
        ...binding.settings,
        providerName: name,
        permissionMode: 'never',
      });
      fiber = loading;
      await loading;
      check();
      instance = ctx.subagents.getProvider(name);
      if (!instance || !current()) throw new AppError(agentErrors.unavailable, 503);
      const prompt =
        (launch?.prefix ?? '') +
        (tools
          ? 'Use the devdoc MCP tools for this task. Discover the exact requested tool by name before calling it.\n'
          : '') +
        spec.prompt[0].text;
      const request = {
        provider: name,
        parent: spec.parent,
        cwd,
        delivery: 'caller' as const,
        label: spec.label,
        signal,
        prompt: [{ type: 'text' as const, text: prompt }],
      };
      const pinned = instance;
      session.model('waiting', 0);
      child = await ticket.run(true, () => startChecked(ctx, workspace, pinned, request));
      return child;
    },
    verify(candidate: Activation) {
      return (
        spent &&
        !!child &&
        candidate.childId === child.childId &&
        child.childId !== spec.parent.session.id &&
        current()
      );
    },
    async dispose() {
      owner.abort();
      ticket.disable();
      try {
        await fiber?.dispose();
      } finally {
        try {
          await release?.();
        } finally {
          await tools?.close();
        }
      }
    },
  };
}
