import * as React from 'react';
import type { AgentActivity } from '../shared/agentRun';
import { RunSnapshot, type AgentRun } from './runSnapshot';
import type { WritingInput, parseProposal } from '../shared/writing';
import type { DocumentDraft } from './drafts';
import { compareText, type Comparison } from './textReview';

type WritingRequest = (
  input: WritingInput,
  signal: AbortSignal,
  report: (activity: AgentActivity) => void,
) => Promise<ReturnType<typeof parseProposal>>;

interface WritingLocation {
  workspacePath: string;
  projectPath: string;
  directory: string;
  path: string;
}

type Entry = { instruction: string } & (
  | { phase: 'input' }
  | ({
      target: WritingLocation & {
        workspaceId: string;
        branch?: string;
        docType: WritingInput['docType'];
      };
    } & (
      | { phase: 'stopped' }
      | { phase: 'running'; source: DocumentDraft; run: AgentRun }
      | { phase: 'failed'; error: unknown }
      | {
          phase: 'review';
          source: DocumentDraft;
          missingSkill: string | null;
          comparison: Comparison;
          open: boolean;
        }
    ))
);
type Snapshot = ReadonlyMap<string, Entry>;

export interface WritingProps {
  writing?: Pick<WritingDrafts, 'edit' | 'start' | 'stop' | 'review'>;
  useWriting?: <T>(select: (entries: Snapshot) => T) => T;
}
export const WritingContext = React.createContext<WritingProps>({});

/** One plugin owns the pending requests. A panel only observes its own draft. */
export class WritingDrafts {
  private readonly entries = new RunSnapshot<Snapshot>(new Map());
  readonly getSnapshot = this.entries.getSnapshot;
  readonly subscribe = this.entries.subscribe;
  private readonly running = new Map<string, AbortController>();
  private closed = false;

  constructor(private readonly request: WritingRequest) {}

  private publish(key: string, value: Entry) {
    if (this.closed) return;
    const next = new Map(this.getSnapshot());
    if (value.phase === 'input' && !value.instruction) next.delete(key);
    else next.set(key, value);
    this.entries.publish(next);
  }
  readonly edit = (key: string, instruction: string) => {
    if (!this.running.has(key) && this.getSnapshot().get(key)?.phase !== 'review')
      this.publish(key, { phase: 'input', instruction });
  };
  readonly review = (
    key: string,
    current: Entry,
    next: Comparison | 'back' | 'resume' | 'dismiss',
  ) => {
    if (current.phase !== 'review' || current !== this.getSnapshot().get(key)) return;
    if (next === 'dismiss') this.publish(key, { phase: 'input', instruction: current.instruction });
    else if (typeof next === 'string') this.publish(key, { ...current, open: next === 'resume' });
    else this.publish(key, { ...current, comparison: next });
  };
  readonly stop = (key: string) => this.running.get(key)?.abort();
  readonly start = async (
    key: string,
    source: DocumentDraft,
    input: WritingInput,
    location: WritingLocation,
  ) => {
    if (this.closed || this.running.has(key) || this.getSnapshot().get(key)?.phase === 'review')
      return;
    const controller = new AbortController();
    this.running.set(key, controller);
    // Navigation metadata stays local. The model receives only the original WritingInput.
    const { instruction } = input;
    const target = {
      ...location,
      docType: input.docType,
      workspaceId: input.workspaceId,
      branch: source.expectedBranch,
    };
    const startedAt = Date.now();
    this.publish(key, { phase: 'running', target, instruction, source, run: { startedAt } });
    let entry: Entry;
    try {
      const proposal = await this.request(input, controller.signal, (activity) => {
        if (controller.signal.aborted) return;
        this.publish(key, {
          phase: 'running',
          target,
          instruction,
          source,
          run: { startedAt, lastActivityAt: Date.now(), activity },
        });
      });
      controller.signal.throwIfAborted();
      entry = {
        phase: 'review',
        target,
        source,
        instruction,
        open: true,
        missingSkill: proposal.missingSkill,
        comparison: compareText(source.text, proposal.content),
      };
    } catch (error) {
      entry = { phase: 'failed', target, instruction, error };
    }
    this.running.delete(key);
    this.publish(
      key,
      controller.signal.aborted ? { phase: 'stopped', target, instruction } : entry,
    );
  };
  close() {
    this.closed = true;
    for (const pending of this.running.values()) pending.abort();
    this.entries.close();
  }
}
