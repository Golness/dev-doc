/** Closed owner-facing commands. Grants and tokens never cross the browser boundary. */
import { agentFailure } from './errors/agent';
import { AGENT_IDENTIFIER_BYTES, count, flag, invalid, object, textValue } from './agentValues';

// A reduction may add one step beyond the input count. Steps are zero-based.
export const JOB_LIMITS = {
  identifierBytes: AGENT_IDENTIFIER_BYTES,
  attempts: 10,
  inputs: 8,
  steps: 128,
  resultBytes: 16 * 1024,
  eventsPerPage: 64,
  jobsPerPage: 20,
} as const;

export type AgentCommand = { workspaceId: string } & (
  | { operation: 'startAgentJob'; recipe: string; inputRef: string; key: string }
  | { operation: 'cancelAgentJob' | 'retryAgentJob'; id: string; attempt: number; key: string }
  | { operation: 'getAgentJob'; id: string; after: number }
  | { operation: 'listAgentJobs'; before: number }
);

export function parseAgentCommand(v: Record<string, unknown>): AgentCommand | undefined {
  const op = v.operation;
  const base = 'operation workspaceId ';
  switch (op) {
    case 'startAgentJob':
      object(v, base + 'recipe inputRef key');
      return {
        operation: op,
        workspaceId: textValue(v.workspaceId),
        recipe: textValue(v.recipe),
        inputRef: textValue(v.inputRef),
        key: textValue(v.key),
      };
    case 'cancelAgentJob':
    case 'retryAgentJob':
      object(v, base + 'id attempt key');
      return {
        operation: op,
        workspaceId: textValue(v.workspaceId),
        id: textValue(v.id),
        attempt: count(v.attempt, JOB_LIMITS.attempts) || invalid(),
        key: textValue(v.key),
      };
    case 'listAgentJobs':
      object(v, base + 'before');
      return { operation: op, workspaceId: textValue(v.workspaceId), before: count(v.before) };
    case 'getAgentJob':
      object(v, base + 'id after');
      return {
        operation: op,
        workspaceId: textValue(v.workspaceId),
        id: textValue(v.id),
        after: count(v.after),
      };
    default:
      return undefined;
  }
}
function parseEvent(value: unknown) {
  const v = object(value, 'seq attempt phase step');
  return {
    seq: count(v.seq),
    attempt: count(v.attempt, JOB_LIMITS.attempts),
    phase: textValue(v.phase),
    step: v.step === null ? null : count(v.step, JOB_LIMITS.steps - 1),
  };
}
export function status(v: unknown) {
  switch (v) {
    case 'queued':
    case 'running':
    case 'cancelling':
    case 'succeeded':
    case 'failed':
    case 'interrupted':
      return v;
    default:
      return invalid();
  }
}
export function parseJob(value: unknown) {
  const v = object(
    value,
    'id attempt status terminal revision phase accepted total retryable events result error',
  );
  if (!Array.isArray(v.events) || v.events.length > JOB_LIMITS.eventsPerPage) return invalid();
  const total = count(v.total, JOB_LIMITS.steps) || invalid();
  const events = v.events.map(parseEvent);
  const revision = count(v.revision);
  if (events.some((e, i) => e.seq > revision || (i > 0 && e.seq !== events[i - 1].seq + 1)))
    return invalid();
  return {
    id: textValue(v.id),
    attempt: count(v.attempt, JOB_LIMITS.attempts) || invalid(),
    status: status(v.status),
    terminal: flag(v.terminal),
    revision,
    phase: textValue(v.phase),
    accepted: count(v.accepted, total),
    total,
    retryable: flag(v.retryable),
    events,
    result: v.result === null ? null : textValue(v.result, JOB_LIMITS.resultBytes),
    error: v.error === null ? null : agentFailure(textValue(v.error)),
  };
}
export type AgentJob = ReturnType<typeof parseJob>;
export function parseList(value: unknown) {
  const v = object(value, 'items cursor');
  if (!Array.isArray(v.items) || v.items.length > JOB_LIMITS.jobsPerPage) return invalid();
  return { items: v.items.map(parseJob), cursor: count(v.cursor) };
}
