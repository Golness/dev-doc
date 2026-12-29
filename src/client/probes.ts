/** One short diagnostic per client plugin instance. Views only observe its progress. */
import { agentErrors } from '../shared/errors/agent';
import * as React from 'react';
import { AppError } from '../shared/errors';
import { isFinalProbeEvent, type ProbeEvent, type ProbeTarget } from '../shared/agentProbe';
import { defaultBackends } from '../shared/delegation';
import { RunSnapshot } from './runSnapshot';
import type { Api } from './api';

export type ProbeState = ProbeEvent | { phase: 'connecting' | 'stopped'; elapsedMs: number };
interface Snapshot {
  key: string;
  workspaceId: string;
  label: string;
  state: ProbeState;
  started: number;
  running: boolean;
}
type Results = Partial<Record<'subagent' | 'delegation', Snapshot>>;

export function probeKey(input: ProbeTarget) {
  if ('provider' in input) return JSON.stringify([input.workspaceId, 'delegation', input.provider]);
  const { provider, model, reasoningEffort } = input.selection;
  return JSON.stringify([input.workspaceId, provider, model, reasoningEffort]);
}

export interface ProbeProps {
  probes?: Pick<ProbeStore, 'start' | 'stop'>;
  useProbe?: <T>(select: (snapshot: Results) => T) => T;
}
export const ProbeContext = React.createContext<ProbeProps>({});

export class ProbeStore {
  private readonly state = new RunSnapshot<Results>({});
  readonly getSnapshot = this.state.getSnapshot;
  readonly subscribe = this.state.subscribe;
  private active?: AbortController;
  private closed = false;

  stop(key: string) {
    if (Object.values(this.getSnapshot()).some((item) => item.running && item.key === key))
      this.active?.abort();
  }
  close() {
    this.closed = true;
    this.active?.abort();
    this.state.close();
  }
  async start(api: Pick<Api, 'testSubagent' | 'testDelegation'>, input: ProbeTarget) {
    if (this.closed || this.active) return;
    const controller = (this.active = new AbortController());
    const { signal } = controller;
    const key = probeKey(input);
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const { workspaceId } = input;
    const mode = 'provider' in input ? 'delegation' : 'subagent';
    const label =
      'provider' in input
        ? (defaultBackends.find((item) => item.provider === input.provider)?.label ??
          input.provider)
        : [input.selection.provider, input.selection.model, input.selection.reasoningEffort]
            .filter(Boolean)
            .join(' / ');
    const update = (state: ProbeState, running = true) =>
      this.state.publish({
        ...this.getSnapshot(),
        [mode]: { key, workspaceId, label, started, state, running },
      });
    update({ phase: 'connecting', elapsedMs: 0 });
    let last: ProbeState;
    try {
      const events =
        'provider' in input ? api.testDelegation(input, signal) : api.testSubagent(input, signal);
      for await (const event of events) {
        signal.throwIfAborted();
        if (isFinalProbeEvent(event)) {
          last = event;
          break;
        }
        update(event);
      }
      last ??= { phase: 'failed', code: agentErrors.testStream, elapsedMs: elapsed() };
    } catch (error) {
      last = {
        phase: 'failed',
        code: error instanceof AppError ? error.code : agentErrors.testStream,
        elapsedMs: elapsed(),
      };
    } finally {
      this.active = undefined;
    }
    update(signal.aborted ? { phase: 'stopped', elapsedMs: elapsed() } : last, false);
  }
}
