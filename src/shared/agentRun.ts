import { count, object } from './agentValues';
import type { SessionId } from './dsh-identity';
import { bounds } from './defaults';
import { AppError } from './errors';
import { transportErrors } from './errors/transport';
import { HOST_REQUEST_TIMEOUT_MS } from './protocol';

export const activityPhases = ['starting', 'executing', 'cleaning'] as const;
export type ActivityPhase = (typeof activityPhases)[number];
export const AGENT_DETAIL_LIMIT = 1024;

export const AGENT_PROGRESS_BYTES = 2 * 1024 * 1024;
const stages = ['starting', 'waiting', 'thinking', 'generating', 'cleaning'] as const;
export interface SubagentAddress {
  readonly parentSessionId: SessionId;
  readonly childSessionId: SessionId;
  readonly mode: 'continuable';
}

// Only workspace parents and local spawn children created by this plugin are navigable.
function isSubagentAddress(value: unknown): value is SubagentAddress {
  const { parentSessionId, childSessionId, mode } = object(
    value,
    'parentSessionId childSessionId mode',
  );
  return (
    mode === 'continuable' &&
    typeof parentSessionId === 'string' &&
    /^dev-doc-[a-f0-9]{64}$/.test(parentSessionId) &&
    typeof childSessionId === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(childSessionId)
  );
}

export interface AgentActivity {
  phase: (typeof stages)[number];
  output: number;
  reasoning: number;
  subagent?: SubagentAddress;
}
export type ProposalEvent<T> =
  | AgentActivity
  | { phase: 'completed'; proposal: T }
  | { phase: 'failed'; error: string };

export function parseProposalEvent<T>(
  raw: unknown,
  parseProposal: (raw: unknown) => T,
): ProposalEvent<T> {
  if (raw && typeof raw === 'object' && 'phase' in raw) {
    if (raw.phase === 'completed') {
      const { proposal } = object(raw, 'phase proposal');
      return { phase: 'completed', proposal: parseProposal(proposal) };
    }
    if (raw.phase === 'failed') {
      const { error } = object(raw, 'phase error');
      if (typeof error === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error))
        return { phase: 'failed', error };
    }
    const phase = stages.find((stage) => stage === raw.phase);
    if (phase) {
      const { output, reasoning, subagent } = object(
        raw,
        'subagent' in raw ? 'phase output reasoning subagent' : 'phase output reasoning',
      );
      const activity: AgentActivity = { phase, output: count(output), reasoning: count(reasoning) };
      if ('subagent' in raw) {
        if (phase === 'starting' || !isSubagentAddress(subagent))
          throw new AppError(transportErrors.invalidResponse, 502);
        activity.subagent = subagent;
      }
      return activity;
    }
  }
  throw new AppError(transportErrors.invalidResponse, 502);
}

export const promptTimeoutMs =
  bounds.agents.executionMs[1] + bounds.agents.startupMs[1] + 2 * HOST_REQUEST_TIMEOUT_MS;
