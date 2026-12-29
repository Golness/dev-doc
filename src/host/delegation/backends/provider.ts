import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { SessionId } from '../../../shared/dsh-identity';
import { delegationProviders } from '../../../shared/delegation';
import type { ProcessHandle, Subprocess } from '../../contracts';
import {
  createScopedDelegationProvider,
  type DelegationSession,
  type StartRequest,
} from '../bridge';
import { acp } from './acp';
import { claude, claudeArgs } from './claude';
import { environment } from './environment';
import { openTools } from './mcp';
import { Wire, check, identifier, object, result, text, type Frame, type Turn } from './wire';
import type { TaskAccess } from '../../execution/access';

interface Route {
  provider: string;
  model: string;
  reasoningEffort?: string;
  target: string;
  effort?: string;
}

interface BackendTask {
  cwd: string;
  label: string;
  signal: AbortSignal;
  access: TaskAccess;
}

export interface AcpClient {
  readTextFile?(params: Frame): Promise<Frame>;
  writeTextFile?(params: Frame): Promise<Frame>;
  terminal?(method: string, params: Frame): Promise<Frame>;
  close(): Promise<void>;
}

/** Deployment callbacks are scoped to a single activation and must honor its abort signal. */
interface Backend {
  kind: 'claude-code' | 'acp';
  isolated?: boolean;
  /** Deployment-owned discovery, never supplied by a prompt or workspace. */
  installedSkill?: (name: string) => string | undefined;
  sharedSkillPaths?: boolean;
  projection?: import('../../skills/task').TaskProjection;
  approve?: (task: BackendTask, operation: string, details: Frame) => Promise<boolean>;
  openClient?: (task: BackendTask) => AcpClient;
  /** Agent-specific launcher settings for controls outside the wire protocol. */
  configure?: (task: BackendTask) => { args?: readonly string[]; env?: Backend['env'] };
  argv: readonly string[];
  env?: Readonly<Record<string, string>>;
  routes?: readonly Route[];
}

/** Protocols only control their own features. Other switches need a deployment launcher. */
function supportsAccess(config: Backend, access: TaskAccess) {
  if (config.configure) return true;
  if (access.nativeTools === false) return config.isolated === true;
  switch (config.kind) {
    case 'claude-code':
      return (
        access.plugins !== false && access.projectInstructions !== false && access.images !== false
      );
    case 'acp':
      return (
        !access.denyTools?.length &&
        Object.entries(access).every(
          ([key, value]) => value !== false || ['approvals', 'sharedSkillPaths'].includes(key),
        )
      );
  }
}

function start(
  subprocess: Subprocess,
  config: Backend,
  request: StartRequest,
  session: DelegationSession,
) {
  const { kind, argv, routes } = config;
  const selected = request.agentOptions;
  const route =
    selected &&
    routes?.find(
      (item) =>
        item.provider === selected.provider &&
        item.model === selected.model &&
        item.reasoningEffort === selected.reasoningEffort,
    );
  check(!selected || route);
  check(isAbsolute(request.cwd) && request.prompt.length === 1);
  const block = object(request.prompt[0]);
  check(block.type === 'text');
  for (const tool of session.tools) check(/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name));
  const owner = new AbortController();
  const signal = AbortSignal.any([owner.signal, request.signal, session.signal]);
  signal.throwIfAborted();
  const access = session.access ?? {};
  const task = { cwd: request.cwd, label: request.label, signal, access };
  const approve = config.approve;
  const turn: Turn = {
    approve:
      approve && access.approvals !== false && access.nativeTools !== false
        ? async (operation, details) => {
            signal.throwIfAborted();
            const allowed = await approve(task, operation, structuredClone(details));
            signal.throwIfAborted();
            return allowed === true;
          }
        : undefined,
    session,
    signal,
    cwd: request.cwd,
    prompt: text(block.text),
    model: route?.target,
    effort: route?.effort,
  };
  let child: ProcessHandle | undefined;
  let tools: Awaited<ReturnType<typeof openTools>> | undefined;
  let wire: Wire | undefined;
  let cleanupFailed = false;

  function stop() {
    owner.abort();
    child?.stdout?.destroy();
    child?.stdin?.destroy();
    try {
      child?.terminate();
    } catch {
      cleanupFailed = true;
    }
  }
  signal.addEventListener('abort', stop, { once: true });

  async function execute() {
    try {
      const prepared =
        session.task &&
        (await session.task.launch(
          config.installedSkill?.(session.task.name),
          config.sharedSkillPaths !== false && access.sharedSkillPaths !== false,
          config.projection,
        ));
      if (prepared) {
        turn.cwd = task.cwd = prepared.executionCwd;
        turn.prompt = prepared.prefix + turn.prompt;
      }
      if (kind === 'acp' && access.nativeTools !== false) turn.client = config.openClient?.(task);
      const launch = config.configure?.({ ...task, cwd: turn.cwd });
      if (session.tools.length) {
        tools = await openTools(session, owner);
        turn.mcp = tools.spec;
      }
      const env = environment({ ...config.env, ...launch?.env }, access.nativeTools === false);
      if (prepared) {
        const cleared = new Set(prepared.clear);
        for (const k of Object.keys(env)) if (cleared.has(k.toUpperCase())) env[k] = undefined;
        Object.assign(env, prepared.env);
      }
      if (kind === 'claude-code' && turn.mcp) Object.assign(env, turn.mcp.env);
      const flags = kind === 'claude-code' ? claudeArgs(turn) : [];
      signal.throwIfAborted();
      child = subprocess.spawn({
        argv: [...argv, ...(launch?.args ?? []), ...flags],
        cwd: prepared?.cwd ?? turn.cwd,
        env,
        graceMs: 1000,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 8192 } },
      });
      const fail = () => owner.abort();
      void child.done.catch(fail);
      child.stdin?.on('error', fail);
      child.stdout?.on('error', fail);
      check(child.stdin && child.stdout);
      signal.throwIfAborted();
      wire = new Wire(child.stdout, child.stdin, signal, kind === 'acp');
      session.model('waiting', 0);
      const reply = await (kind === 'acp' ? acp(wire, turn) : claude(wire, turn));
      signal.throwIfAborted();
      if (reply.stopReason === 'completed' && tools) check(tools.listed());
      return reply;
    } catch {
      return result(session.signal.aborted || request.signal.aborted ? 'aborted' : 'error');
    } finally {
      // Signal in-flight calls before waiting for any process, pipe or callback.
      owner.abort();
      signal.removeEventListener('abort', stop);
      const settled = await Promise.allSettled([
        Promise.resolve().then(() => turn.client?.close()),
        tools?.close(),
        wire?.close(),
        child?.done,
        (async () => {
          if (child) check(await child.waitForExit());
        })(),
      ]);
      if (settled.some((item) => item.status === 'rejected')) cleanupFailed = true;
    }
  }
  const pending = execute();
  return {
    id: brandString<SessionId>('devdoc-' + randomUUID()),
    result: pending,
    async dispose() {
      owner.abort();
      await pending;
      if (cleanupFailed) throw new Error('Delegation cleanup failed');
    },
  };
}

/** Register with the public DSH provider API under a separate deployment name. */
export function createDelegationBackend(name: string, subprocess: Subprocess, backend: Backend) {
  check(
    !delegationProviders.some((id) => id === name) &&
      (backend.kind === 'acp' || backend.kind === 'claude-code') &&
      (backend.isolated === undefined || typeof backend.isolated === 'boolean'),
  );
  check(
    Array.isArray(backend.argv) &&
      backend.argv.length &&
      backend.argv.every((arg) => typeof arg === 'string' && !arg.includes('\0')) &&
      isAbsolute(backend.argv[0]),
  );
  const { approve, openClient, configure, installedSkill, projection, ...settings } = backend;
  const config = {
    ...structuredClone(settings),
    approve,
    openClient,
    configure,
    installedSkill,
    projection,
  };
  const routes = config.routes ?? [];
  const seen = new Set<string>();
  for (const route of routes) {
    const key = JSON.stringify([
      identifier(route.provider),
      identifier(route.model),
      route.reasoningEffort,
    ]);
    check(!seen.has(key) && !identifier(route.target).startsWith('-'));
    seen.add(key);
    if (route.reasoningEffort !== undefined) {
      identifier(route.reasoningEffort);
      check(route.effort !== undefined);
    }
    if (route.effort !== undefined) check(!identifier(route.effort).startsWith('-'));
  }
  return createScopedDelegationProvider(
    name,
    async (request: StartRequest, session) => {
      check(session);
      return start(subprocess, config, request, session);
    },
    {
      requiresSession: true,
      taskEnvironment: true,
      agentOptions: routes.length > 0,
      supportsAccess: (access) => supportsAccess(config, access),
    },
  );
}
