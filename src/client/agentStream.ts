/** Consume real progress records, including split UTF-8 chunks. A broken stream is never success. */
import { jobErrors, runErrors } from '../shared/errors/agent';
import { HOST_API_PATH, JSON_RESPONSE_BYTES } from '../shared/protocol';
import { transportErrors } from '../shared/errors/transport';
import { responseError } from '../shared/errors/response';
import { AppError } from '../shared/errors';
import type { Command } from '../shared/workspace';
import {
  AGENT_PROGRESS_BYTES,
  promptTimeoutMs,
  type AgentActivity,
  type ProposalEvent,
} from '../shared/agentRun';

interface StreamOptions<T> {
  timeoutMs: number;
  maxBytes: number;
  errorCode: string;
  parse: (raw: unknown) => T;
  final: (event: T) => boolean;
}

export async function requestProposal<T>(
  command: Command,
  caller: AbortSignal,
  parse: (raw: unknown) => ProposalEvent<T>,
  report: (activity: AgentActivity) => void,
) {
  const stream = readAgentStream(command, caller, {
    timeoutMs: promptTimeoutMs,
    maxBytes: AGENT_PROGRESS_BYTES + JSON_RESPONSE_BYTES,
    errorCode: transportErrors.invalidResponse,
    parse,
    final: (event) => event.phase === 'completed' || event.phase === 'failed',
  });
  for await (const event of stream) {
    if (event.phase === 'failed') throw responseError({ error: event.error }, 502, 'host');
    if (event.phase === 'completed') return event.proposal;
    report(event);
  }
  throw new AppError(transportErrors.invalidResponse, 502);
}

export async function* readAgentStream<T>(
  command: Command,
  caller: AbortSignal,
  { timeoutMs, maxBytes, errorCode, parse, final }: StreamOptions<T>,
): AsyncGenerator<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([caller, deadline]);
  const disconnected = () => new AppError(jobErrors.disconnected, 502);
  const invalid = () => new AppError(errorCode, 502);
  try {
    const response = await fetch(HOST_API_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify(command),
      signal,
    }).catch(() => {
      throw disconnected();
    });
    const reader = response.body?.getReader();
    if (!reader) throw invalid();
    let buffer = '',
      bytes = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
      while (true) {
        const chunk = await reader.read().catch(() => {
          throw disconnected();
        });
        signal.throwIfAborted();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) throw invalid();
        buffer += decoder.decode(chunk.value, { stream: true });
        if (!response.ok) continue;
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const event = parse(JSON.parse(buffer.slice(0, end)));
          buffer = buffer.slice(end + 1);
          yield event;
          if (final(event)) return;
        }
      }
      buffer += decoder.decode();
      if (!response.ok) {
        const value: unknown = JSON.parse(buffer);
        throw responseError(value, response.status, 'host');
      }
      throw invalid();
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (cause) {
    if (deadline.aborted) throw new AppError(runErrors.executionTimeout, 504);
    if (cause instanceof AppError) throw cause;

    throw invalid();
  }
}
