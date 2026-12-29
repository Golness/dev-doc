import { currentWorkspace } from '../workspaceRegistry';
/** DSH owns the persisted root. A runner reservation owns one reference until child cleanup. */
import { agentErrors, runErrors } from '../../shared/errors/agent';
import { createHash } from 'node:crypto';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { SessionId } from '../../shared/dsh-identity';
import { AppError } from '../../shared/errors';
import type { RegisteredWorkspace } from '../contracts';
import type { AgentModels } from './models';
import type { Isolation, Owner } from './runner';
import { resolveOwner } from '../subagents/scope';
import { ownsParent, type Agent, type ParentHandle, type Services } from './activation';

export function scopeOf(workspace: RegisteredWorkspace) {
  return createHash('sha256')
    .update(JSON.stringify(['owner', workspace.id, workspace.path]))
    .digest('hex');
}

// The identity survives plugin reloads without a second writable session index.
export function parentId(workspace: RegisteredWorkspace) {
  return brandString<SessionId>('dev-doc-' + scopeOf(workspace));
}

interface Entry {
  users: number;
  controller: AbortController;
  ready: Promise<Agent>;
  owned?: ParentHandle;
  closing?: Promise<void>;
}

export class WorkspaceParents {
  private readonly entries = new Map<SessionId, Entry>();
  private readonly reservations = new Set<{
    parent: SessionId;
    child: () => string | undefined;
    invalidate: () => void;
    done: Promise<boolean>;
  }>();
  constructor(private readonly ctx: Services) {}

  /** Include setup and teardown, during which DSH may see no active child. */
  async stopSessions(ids: ReadonlySet<string>) {
    const pending: Promise<boolean>[] = [];
    for (const entry of this.reservations) {
      const child = entry.child();
      if (ids.has(entry.parent) || (child && ids.has(child))) {
        entry.invalidate();
        pending.push(entry.done);
      }
    }
    if ((await Promise.all(pending)).includes(false)) throw new AppError(agentErrors.cleanup);
  }

  private registered(w: RegisteredWorkspace) {
    const current = currentWorkspace(this.ctx.workspaceRegistry, w);
    if (!current) throw new AppError(agentErrors.parent, 409);
    return current;
  }

  private async open(w: RegisteredWorkspace, id: SessionId, entry: Entry) {
    const { signal } = entry.controller;
    const { agents, sessionPersistence, sessionTitle } = this.ctx;
    const valid = (header: Agent['session']['header']) =>
      header.cwd === w.path && !header.parentSession && !header.origin && !header.isSeeded;
    signal.throwIfAborted();
    this.registered(w);
    let parent = agents.get(id);
    let created = false;
    if (!parent) {
      const stored = await sessionPersistence.stat(id, { signal });
      signal.throwIfAborted();
      this.registered(w);
      if (stored && (stored.header.id !== id || !valid(stored.header))) {
        throw new AppError(agentErrors.parent, 409);
      }
      parent = agents.get(id);
      if (!parent) {
        created = !stored;
        entry.owned = stored
          ? await agents.resume({ resumeSessionId: id, signal })
          : await agents.create({ sessionId: id, meta: { cwd: w.path }, signal });
        parent = entry.owned.agent;
      }
    }
    signal.throwIfAborted();
    if (parent.session.id !== id || !valid(parent.session.header) || agents.get(id) !== parent)
      throw new AppError(agentErrors.parent, 409);
    const workspace = this.registered(w);
    if (created) sessionTitle.rename(parent.session, 'DevDoc · 后台任务');
    if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id);
    signal.throwIfAborted();
    if (!this.registered(w).sessionIds.includes(id) || agents.get(id) !== parent)
      throw new AppError(agentErrors.parent, 409);
    return parent;
  }

  private async acquire(w: RegisteredWorkspace, signal: AbortSignal) {
    const id = parentId(w);
    let current = this.entries.get(id);
    while (current?.closing) {
      await current.closing;
      current = this.entries.get(id);
    }
    signal.throwIfAborted();
    if (!current) {
      const entry: Entry = {
        users: 0,
        controller: new AbortController(),
        ready: Promise.resolve().then(() => this.open(w, id, entry)),
      };
      this.entries.set(id, entry);
      current = entry;
    }
    const entry = current;
    entry.users++;
    // Each waiter has its own abort. Only the last one can cancel shared setup.
    const release = () => {
      if (--entry.users) return Promise.resolve();
      entry.closing = entry.ready
        .catch(() => undefined)
        .then(async () => {
          await entry.owned?.dispose();
          this.entries.delete(id);
        });
      entry.controller.abort();
      return entry.closing;
    };
    return { entry, release };
  }

  /** Resolve the parent inside AgentRunner's capacity and startup deadline. */
  owner(workspace: RegisteredWorkspace, models: AgentModels): Owner {
    const { id, path, title, sessionIds } = workspace;
    const w = { id, path, title, sessionIds };
    return {
      reserve: (call, signal, invalidate, onModel) => {
        const provider = this.ctx.subagents.getProvider('spawn');
        if (!provider) throw new AppError(agentErrors.unavailable, 503);
        if (
          provider.inheritsParentContext !== false ||
          provider.capabilities.agentOptions !== true ||
          provider.continuable !== true
        )
          throw new AppError(runErrors.policyDenied, 403);
        return this.withParent(w, signal, invalidate, (parent) =>
          resolveOwner(this.ctx, w, parent, models, provider).reserve(
            call,
            signal,
            invalidate,
            onModel,
          ),
        );
      },
    };
  }

  /** The activation owns the lease until its handle and all scoped listeners have drained. */
  withParent(
    w: RegisteredWorkspace,
    signal: AbortSignal,
    invalidate: () => void,
    reserve: (parent: Agent) => Isolation,
  ): Isolation {
    const ctx = this.ctx;
    let parent: Agent | undefined;
    let unwatch: ReturnType<Services['on']> | undefined;
    let child: Isolation | undefined;
    let activatedId: string | undefined;
    let release: (() => Promise<void>) | undefined;
    let settled!: (clean: boolean) => void;
    const reservations = this.reservations;
    const reservation = {
      parent: parentId(w),
      child: () => child?.subagent?.childSessionId ?? activatedId,
      invalidate,
      done: new Promise<boolean>((resolve) => {
        settled = resolve;
      }),
    };
    return {
      get subagent() {
        return child?.subagent;
      },
      start: async () => {
        reservations.add(reservation);
        const lease = await this.acquire(w, signal);
        release = lease.release;
        signal.throwIfAborted();
        let abort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        });
        try {
          parent = await Promise.race([lease.entry.ready, cancelled]);
        } catch {
          throw new AppError(agentErrors.parent, 409);
        } finally {
          signal.removeEventListener('abort', abort);
        }
        signal.throwIfAborted();
        unwatch = ctx.on(
          'agent/disposed',
          ({ agent }) => {
            if (agent === parent) invalidate();
          },
          { global: true },
        );
        child = reserve(parent);
        const activation = await child.start(signal);
        activatedId = activation.childId;
        return activation;
      },
      skillConfirmed: () => child?.skillConfirmed?.() === true,
      verify: (activation) => {
        if (!parent || !ownsParent(ctx, w, parent)) {
          invalidate();
          return false;
        }
        return child?.verify(activation) ?? false;
      },
      failureDetail: () => child?.failureDetail?.(),
      async dispose() {
        let clean = false;
        try {
          try {
            try {
              await child?.dispose();
            } finally {
              await unwatch?.();
            }
            // Our last release can dispose the parent itself.
            if (parent && !ownsParent(ctx, w, parent)) invalidate();
          } finally {
            await release?.();
          }
          clean = true;
        } finally {
          reservations.delete(reservation);
          settled(clean);
        }
      },
    };
  }
}
