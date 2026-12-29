import { agentErrors } from '../shared/errors/agent';
import { PROBE_STREAM_TIMEOUT_MS } from '../shared/protocol';
import type { AgentActivity } from '../shared/agentRun';
import { parseWritingEvent, type WritingInput } from '../shared/writing';
import { readAgentStream, requestProposal } from './agentStream';
import type { Command } from '../shared/workspace';
import {
  isFinalProbeEvent,
  PROBE_STREAM_BYTES,
  parseProbeEvent,
  type ProbeInput,
  type DelegationProbeInput,
  type ProbeEvent,
} from '../shared/agentProbe';

function requestProbe(
  command: Extract<Command, { operation: 'testSubagent' | 'testDelegation' }>,
  caller: AbortSignal,
): AsyncGenerator<ProbeEvent> {
  return readAgentStream(command, caller, {
    timeoutMs: PROBE_STREAM_TIMEOUT_MS,
    maxBytes: PROBE_STREAM_BYTES,
    errorCode: agentErrors.testStream,
    parse: parseProbeEvent,
    final: isFinalProbeEvent,
  });
}

export function testSubagent(input: ProbeInput, caller: AbortSignal) {
  return requestProbe({ ...input, operation: 'testSubagent' }, caller);
}

export function testDelegation(input: DelegationProbeInput, caller: AbortSignal) {
  return requestProbe({ ...input, operation: 'testDelegation' }, caller);
}

export function requestWriting(
  input: WritingInput,
  caller: AbortSignal,
  report: (activity: AgentActivity) => void,
) {
  return requestProposal(
    { ...input, operation: 'optimizeWriting' },
    caller,
    parseWritingEvent,
    report,
  );
}
