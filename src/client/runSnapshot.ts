import type { AgentActivity } from '../shared/agentRun';

export interface AgentRun {
  startedAt: number;
  lastActivityAt?: number;
  activity?: AgentActivity;
}

/** A panel observes the plugin's request. Losing a listener must not stop other panels. */
export class RunSnapshot<T> {
  private readonly listeners = new Set<() => void>();
  private current: T;
  private closed = false;

  constructor(private readonly initial: T) {
    this.current = initial;
  }

  readonly getSnapshot = () => this.current;
  readonly subscribe = (listener: () => void) => {
    if (!this.closed) this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  publish(next: T) {
    if (this.closed) return;
    this.current = next;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* An observer cannot cancel the request. */
      }
    }
  }

  close() {
    this.closed = true;
    this.listeners.clear();
    this.current = this.initial;
  }
}
