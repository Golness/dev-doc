/** Short, owner-only probe. It never accepts a prompt, path, provider credentials or tools. */
import { agentErrors, agentFailure } from './errors/agent';
import { transportErrors } from './errors/transport';
import { parseAgentModel, type AgentModel } from './agentModels';
import {
  approvedBackend,
  isDelegationProvider,
  type DelegationBackend,
  type DelegationProvider,
} from './delegation';
import { activityPhases, AGENT_DETAIL_LIMIT, type ActivityPhase } from './agentRun';
import { AppError } from './errors';

export const PROBE_STREAM_BYTES = 8 * 1024;
export const PROBE_EXPECTED_REPLY = 'DEV_DOC_OK';
export const PROBE_REPLY_PREVIEW_CHARS = 512;
const MAX_REPLY_CHARS = 1024;
const MAX_WORKSPACE_ID_CHARS = 256;
export type ProbeInput = { workspaceId: string; selection: AgentModel };
export type DelegationProbeInput = { workspaceId: string; provider: DelegationProvider };
export type ProbeTarget = ProbeInput | DelegationProbeInput;
export type ProbeEvent =
  | { phase: ActivityPhase; elapsedMs: number }
  | { phase: 'completed'; elapsedMs: number; reply: string }
  | { phase: 'failed'; elapsedMs: number; code: string; detail?: string };

export function isFinalProbeEvent(event: ProbeEvent) {
  return event.phase === 'completed' || event.phase === 'failed';
}

function probeWorkspace(v: Record<string, unknown>, field: 'selection' | 'provider') {
  if (
    Object.keys(v).some((k) => !['operation', 'workspaceId', field].includes(k)) ||
    typeof v.workspaceId !== 'string' ||
    !v.workspaceId.trim() ||
    v.workspaceId.length > MAX_WORKSPACE_ID_CHARS
  )
    throw new AppError(transportErrors.invalidInput);
  return v.workspaceId;
}

export function parseDelegationProbe(
  v: Record<string, unknown>,
  extra: readonly DelegationBackend[] = [],
): DelegationProbeInput {
  if (!isDelegationProvider(v.provider) || !approvedBackend(v.provider, extra))
    throw new AppError(transportErrors.invalidInput);
  return { workspaceId: probeWorkspace(v, 'provider'), provider: v.provider };
}

export function parseProbeInput(v: Record<string, unknown>): ProbeInput {
  return {
    workspaceId: probeWorkspace(v, 'selection'),
    selection: parseAgentModel(v.selection),
  };
}

export function parseProbeEvent(raw: unknown): ProbeEvent {
  const bad = () => new AppError(agentErrors.testStream, 502);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad();
  const { phase, elapsedMs, code, reply, detail } = raw as Record<string, unknown>;
  if (typeof elapsedMs !== 'number' || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0)
    throw bad();
  const keys = Object.keys(raw);
  const activity = activityPhases.find((candidate) => candidate === phase);
  if (activity) {
    if (keys.length !== 2) throw bad();
    return { phase: activity, elapsedMs };
  }
  switch (phase) {
    case 'completed':
      if (
        keys.length !== 3 ||
        typeof reply !== 'string' ||
        !reply.trim() ||
        reply.length > MAX_REPLY_CHARS
      )
        throw bad();
      return { phase, elapsedMs, reply };
    case 'failed':
      if (typeof code !== 'string' || !/^[A-Z_]{1,64}$/.test(code)) throw bad();
      if (keys.length === 3 && detail === undefined)
        return { phase, elapsedMs, code: agentFailure(code) };
      if (
        keys.length !== 4 ||
        typeof detail !== 'string' ||
        !detail.trim() ||
        detail.length > AGENT_DETAIL_LIMIT
      )
        throw bad();
      const safeCode = agentFailure(code);
      return safeCode === code
        ? { phase, elapsedMs, code, detail }
        : { phase, elapsedMs, code: safeCode };
    default:
      throw bad();
  }
}
