import * as React from 'react';
import { parseRulePage, type RulePage } from '../shared/applicableRules';
import { parseProposalEvent, type AgentActivity } from '../shared/agentRun';
import { transportErrors } from '../shared/errors/transport';
import { AppError } from '../shared/errors';
import type { RuleCommand } from '../shared/workspace';
import { requestProposal } from './agentStream';
import { RunSnapshot, type AgentRun } from './runSnapshot';

export type RuleTarget = Pick<
  RuleCommand,
  'workspaceId' | 'directory' | 'path' | 'expectedProjectPath'
>;
type State = { key: string; workspace: string; target: RuleTarget } & (
  | { phase: 'queued' }
  | { phase: 'running'; run: AgentRun }
  | {
      phase: 'done';
      warning: RulePage['warning'];
      diagnostics?: RulePage['diagnostics'];
      review?: RulePage['review'];
      difference?: RulePage['difference'];
      basis?: RulePage['basis'];
      evidence?: RulePage['evidence'];
      libraryRevision?: string;
      count: number;
    }
  | { phase: 'failed'; error: unknown }
  | { phase: 'stopped' }
);
type Snapshot = ReadonlyMap<string, State>;
type Task = {
  key: string;
  workspace: string;
  target: RuleTarget;
  action: 'parse' | 'auto';
  controller: AbortController;
  resolve: (result: RulePage | undefined) => void;
  reject: (error: unknown) => void;
  result: Promise<RulePage | undefined>;
};
type Request = (
  command: RuleCommand,
  signal: AbortSignal,
  report: (activity: AgentActivity) => void,
) => Promise<RulePage>;
const stream: Request = (command, signal, report) =>
  requestProposal(command, signal, (raw) => parseProposalEvent(raw, parseRulePage), report);

export const ruleKey = (workspace: string, target: RuleTarget) =>
  JSON.stringify([
    workspace,
    target.workspaceId,
    target.expectedProjectPath,
    target.directory,
    target.path,
  ]);

/** Plugin lifetime owns the queue. A panel can detach without cancelling another panel's work. */
export class RuleRuns {
  private readonly entries = new RunSnapshot<Snapshot>(new Map());
  readonly getSnapshot = this.entries.getSnapshot;
  readonly subscribe = this.entries.subscribe;
  private readonly queue = new Map<string, Task>();
  private readonly running = new Map<string, Task>();
  private closed = false;
  constructor(private readonly request: Request = stream) {}

  private publish(entry: State) {
    const next = new Map(this.getSnapshot());
    next.delete(entry.key);
    next.set(entry.key, entry);
    for (const [key, value] of next) {
      if (next.size <= 24) break;
      if (value.phase !== 'running' && value.phase !== 'queued') next.delete(key);
    }
    this.entries.publish(next);
  }
  readonly dismiss = (key: string, expected?: State) => {
    // A stale panel must never clear a newer run for the same document.
    const current = this.getSnapshot().get(key);
    if (
      !current ||
      current.phase === 'running' ||
      current.phase === 'queued' ||
      (expected && expected !== current)
    )
      return;
    const next = new Map(this.getSnapshot());
    next.delete(key);
    this.entries.publish(next);
  };
  readonly stop = (key: string) => {
    const queued = this.queue.get(key);
    if (queued) {
      this.queue.delete(key);
      queued.resolve(undefined);
      this.publish({ key, workspace: queued.workspace, target: queued.target, phase: 'stopped' });
    }
    this.running.get(key)?.controller.abort();
  };

  readonly pending = (workspace: string, target: RuleTarget) => {
    const key = ruleKey(workspace, target);
    const task = this.queue.get(key) ?? this.running.get(key);
    return task && !task.controller.signal.aborted ? task.result : undefined;
  };
  readonly start = (workspace: string, target: RuleTarget, action: 'parse' | 'auto') => {
    const key = ruleKey(workspace, target);
    if (this.closed) return Promise.resolve(undefined);
    const pending = this.queue.get(key) ?? this.running.get(key);
    if (pending) this.stop(key);
    if (this.queue.size >= 16) {
      const error = new AppError(transportErrors.workerBusy, 429);
      this.publish({ key, workspace, target, phase: 'failed', error });
      return Promise.reject(error);
    }
    const result: Promise<RulePage | undefined> = new Promise((resolve, reject) => {
      this.queue.set(key, {
        key,
        workspace,
        target,
        action,
        controller: new AbortController(),
        get result() {
          return result;
        },
        resolve,
        reject,
      });
    });
    this.publish({ key, workspace, target, phase: 'queued' });
    this.pump();
    return result;
  };
  private pump() {
    for (const [key, task] of this.queue) {
      if (this.closed || this.running.size >= 2) return;
      if (this.running.has(key)) continue;
      this.queue.delete(key);
      this.running.set(key, task);
      void this.execute(task);
    }
  }
  private async execute(task: Task) {
    const {
      key,
      workspace,
      target,
      action,
      controller: { signal },
    } = task;
    const scope = { key, workspace, target };
    const startedAt = Date.now();
    this.publish({ ...scope, phase: 'running', run: { startedAt } });
    try {
      const page = await this.request(
        {
          operation: 'applicableRules',
          ...target,
          action,
        },
        signal,
        (activity) => {
          if (signal.aborted) return;
          this.publish({
            ...scope,
            phase: 'running',
            run: { startedAt, activity, lastActivityAt: Date.now() },
          });
        },
      );
      signal.throwIfAborted();
      const active = new Set(page.snapshot?.catalog?.active);
      this.publish({
        ...scope,
        phase: 'done',
        warning: page.warning,
        review: page.review,
        difference: page.difference,
        basis: page.basis,
        evidence: page.evidence,
        libraryRevision: page.snapshot?.revision,
        diagnostics: page.diagnostics,
        count: page.selected.filter((id) => active.has(id)).length,
      });
      task.resolve(page);
    } catch (error) {
      if (signal.aborted) {
        if (!this.queue.has(key)) this.publish({ ...scope, phase: 'stopped' });
        task.resolve(undefined);
      } else {
        this.publish({ ...scope, phase: 'failed', error });
        task.reject(error);
      }
    } finally {
      this.running.delete(key);
      this.pump();
    }
  }
  close() {
    this.closed = true;
    for (const task of this.queue.values()) task.resolve(undefined);
    this.queue.clear();
    for (const task of this.running.values()) task.controller.abort();
    this.entries.close();
  }
}

export interface RuleProps {
  rules?: Pick<RuleRuns, 'start' | 'stop' | 'dismiss' | 'pending'>;
  useRules?: <T>(select: (entries: Snapshot) => T) => T;
}
export const emptyRules: NonNullable<RuleProps['useRules']> = (select) => select(new Map());
export const RuleContext = React.createContext<
  RuleProps & {
    workspace: string;
    displayedRuleKey?: React.MutableRefObject<string | undefined>;
    reviewRequest?: { key: string; consume: () => void };
  }
>({
  workspace: '',
});

export function useRuleSchedule() {
  const { rules, workspace } = React.useContext(RuleContext);
  return (target: RuleTarget, parse = true) => {
    if (!rules) return;
    if (!parse) {
      rules.stop(ruleKey(workspace, target));
      return;
    }
    // Save receipts must never be reclassified as failed by an independent analysis.
    void rules.start(workspace, target, 'auto').catch(() => {
      /* Reported in the task tray. */
    });
  };
}
