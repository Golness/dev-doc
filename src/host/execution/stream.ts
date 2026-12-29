import type { ServerResponse } from 'node:http';
import { AppError } from '../../shared/errors';
import { publicFailure } from '../../shared/errors/response';
import { transportErrors } from '../../shared/errors/transport';
import { JSON_RESPONSE_BYTES } from '../../shared/protocol';
import {
  AGENT_PROGRESS_BYTES,
  type AgentActivity,
  type ProposalEvent,
} from '../../shared/agentRun';

type Terminal = { phase: 'completed' | 'failed' };

/** Coalesce deltas without blocking the model on a slow reader. Always reserve the final frame. */
export async function streamAgent<P extends { phase: string }, T extends Terminal>(
  response: ServerResponse,
  signal: AbortSignal,
  limits: { progressBytes: number; terminalBytes: number },
  run: (report: (progress: P) => void) => Promise<T>,
  failure: (error: unknown) => T,
) {
  signal.throwIfAborted();
  response.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  let remaining = limits.progressBytes;
  let last = -Infinity;
  let latest: P | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sent = new Set<P['phase']>();
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (
      !latest ||
      response.destroyed ||
      response.writableEnded ||
      response.writableNeedDrain ||
      signal.aborted
    )
      return;
    const line = JSON.stringify(latest) + '\n';
    const size = Buffer.byteLength(line);
    if (size > remaining) return;
    remaining -= size;
    last = performance.now();
    sent.add(latest.phase);
    response.write(line);
  };
  const report = (activity: P) => {
    latest = activity;
    const delay = last + 400 - performance.now();
    if (delay <= 0 || !sent.has(activity.phase)) flush();
    else timer ??= setTimeout(flush, delay);
  };
  let terminal: T;
  try {
    terminal = await run(report);
  } catch (error) {
    terminal = failure(error);
  } finally {
    clearTimeout(timer);
  }
  if (response.destroyed || response.writableEnded) return;
  let line = JSON.stringify(terminal) + '\n';
  if (Buffer.byteLength(line) > limits.terminalBytes) {
    line = JSON.stringify(failure(new AppError(transportErrors.responseTooLarge, 502))) + '\n';
    if (Buffer.byteLength(line) > limits.terminalBytes) {
      response.destroy();
      return;
    }
  }
  response.end(line);
}

export function streamProposal<T>(
  response: ServerResponse,
  signal: AbortSignal,
  run: (report: (activity: AgentActivity) => void) => Promise<T>,
) {
  return streamAgent<AgentActivity, Exclude<ProposalEvent<T>, AgentActivity>>(
    response,
    signal,
    { progressBytes: AGENT_PROGRESS_BYTES, terminalBytes: JSON_RESPONSE_BYTES },
    async (report) => {
      const proposal = await run(report);
      signal.throwIfAborted();
      return { phase: 'completed', proposal };
    },
    (error) => ({ phase: 'failed', error: publicFailure(error, signal.aborted).code }),
  );
}
