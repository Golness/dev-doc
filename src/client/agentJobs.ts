/** Shared, non-overlapping polling. Disconnecting a view never cancels a job. */
import { agentErrors, jobErrors } from '../shared/errors/agent';
import { defaults } from '../shared/defaults';
import { request } from './api';
import { AppError } from '../shared/errors';
import { type AgentCommand, type AgentJob, parseJob, parseList } from '../shared/agentJobs';

export async function agentRequest(cmd: AgentCommand, signal: AbortSignal) {
  const result = await request(cmd, signal);
  return cmd.operation === 'listAgentJobs' ? parseList(result) : parseJob(result);
}
const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 410]);
const MAX_BACKOFF_EXPONENT = 9;

type Update = { job: AgentJob } | { error: string };
type Listener = (event: Update) => void;
type Watch = {
  listeners: Set<Listener>;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  latest?: AgentJob;
};

/** Own one instance per Client scope and release subscriptions on unmount. */
export class AgentProgress {
  constructor(private readonly polling = defaults.polling) {}
  private readonly watches = new Map<string, Watch>();
  subscribe(workspaceId: string, id: string, listener: Listener) {
    const key = JSON.stringify([workspaceId, id]);
    const existing = this.watches.get(key);
    const watch: Watch = existing ?? { listeners: new Set(), abort: new AbortController() };
    const deliver: Listener = (value) => {
      try {
        listener(value);
      } catch {
        /* Isolate views. */
      }
    };
    watch.listeners.add(deliver);
    if (!existing) {
      this.watches.set(key, watch);
      this.poll(workspaceId, id, watch);
    } else if (existing.latest) deliver({ job: existing.latest });
    return () => {
      watch.listeners.delete(deliver);
      if (!watch.listeners.size && this.watches.get(key) === watch) {
        this.watches.delete(key);
        watch.abort.abort();
        clearTimeout(watch.timer);
      }
    };
  }
  private poll(workspaceId: string, id: string, watch: Watch) {
    const signal = watch.abort.signal;
    let after = 0,
      failures = 0;
    const next = async () => {
      const { jobMs, jobBackoffMs, jobJitterMs } = this.polling;
      let wait = jobMs;
      try {
        const job = parseJob(
          await request({ operation: 'getAgentJob', workspaceId, id, after }, signal),
        );
        if (signal.aborted) return;
        if (
          job.id !== id ||
          job.revision < after ||
          (job.events.length && job.events[0].seq !== after + 1)
        )
          throw new AppError(agentErrors.response);
        after = job.events.at(-1)?.seq ?? after;
        if (after < job.revision && !job.events.length) throw new AppError(agentErrors.response);
        failures = 0;
        watch.latest = job;
        for (const notify of watch.listeners) notify({ job });
        if (after < job.revision) wait = 0;
        else if (job.terminal) return;
      } catch (error) {
        if (signal.aborted) return;
        for (const notify of watch.listeners)
          notify({ error: error instanceof AppError ? error.code : jobErrors.disconnected });
        if (error instanceof AppError && NON_RETRYABLE_STATUSES.has(error.status)) return;
        wait = Math.min(
          jobBackoffMs,
          jobMs * 2 ** Math.min(++failures, MAX_BACKOFF_EXPONENT) + Math.random() * jobJitterMs,
        );
      }
      if (!signal.aborted)
        watch.timer = setTimeout(() => {
          void next().catch(() => watch.abort.abort());
        }, wait);
    };
    void next().catch(() => watch.abort.abort());
  }
  close() {
    for (const w of this.watches.values()) {
      w.abort.abort();
      clearTimeout(w.timer);
    }
    this.watches.clear();
  }
}
