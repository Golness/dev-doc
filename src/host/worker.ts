import { transportErrors } from '../shared/errors/transport';
import { defaults } from '../shared/defaults';
import { IMAGE_WIRE_LIMIT } from '../shared/images';
/** Own a package-local Worker, private framed handshake and authenticated loopback calls. */
import { createHash, randomBytes } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute } from 'node:path';
import {
  JSON_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  REQUEST_ID_HEADER,
  WORKER_ROUTES,
  WORKER_IDENTITY_BYTES,
} from '../shared/protocol';
import { readResponse } from '../shared/response';
import { AppError, record } from '../shared/workspace';
import type { Subprocess } from './contracts';
import { parseConfig, type HostConfig } from './config';

import { FRAME_LIMIT, readPrivateFrame } from './private-frame';
const MAX_STDERR_BYTES = 8192;
const SHUTDOWN_GRACE_MS = 5000;
const CANCEL_TIMEOUT_MS = 3000;
const MAX_IN_FLIGHT_PER_LANE = 32;

/** Encode UTF-8 JSON with a four-byte big-endian byte length, capped at 64 KiB excluding the header. */
export function frame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value));
  if (!payload.length || payload.length > FRAME_LIMIT) {
    throw new AppError(transportErrors.invalidFrame);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

/**
 * Start a verified packaged binary and return only after handshake and readiness validation.
 * Failed startup waits for process cleanup. The caller owns the returned instance and must
 * await close(), which stops admission, settles pending calls and confirms process exit.
 * Requests validate transport JSON only; callers validate domain schemas. Aborting a request
 * waits for its cancellation attempt, but does not prove that a mutation was rolled back.
 */
export async function startWorker(
  subprocess: Subprocess,
  packageRoot: string,
  database: string,
  config: HostConfig = parseConfig(undefined),
  openVikingWorker = defaults.openVikingWorker,
) {
  const controller = new AbortController();
  const signal = controller.signal;
  const startup = AbortSignal.any([signal, AbortSignal.timeout(config.startupTimeoutMs)]);
  const root = await realpath(packageRoot);
  const binary = await realpath(
    join(
      root,
      'native',
      process.platform + '-' + process.arch,
      process.platform === 'win32' ? 'dev-doc-worker.exe' : 'dev-doc-worker',
    ),
  );
  const rel = relative(root, binary);
  if (isAbsolute(rel) || rel.startsWith('..')) {
    throw new AppError(transportErrors.workerBinaryInvalid, 503);
  }
  const manifest = record(JSON.parse(await readFile(join(root, 'native/manifest.json'), 'utf8')));
  const pkg = record(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')));
  if (
    manifest.protocolVersion !== PROTOCOL_VERSION ||
    manifest.bundleVersion !== pkg.version ||
    manifest.platform !== process.platform ||
    manifest.arch !== process.arch ||
    manifest.sha256 !==
      createHash('sha256')
        .update(await readFile(binary))
        .digest('hex')
  ) {
    throw new AppError(transportErrors.workerBinaryInvalid, 503);
  }
  const child = subprocess.spawn({
    argv: [binary],
    cwd: dirname(binary),
    graceMs: SHUTDOWN_GRACE_MS,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: MAX_STDERR_BYTES } },
  });
  const pending = new Set<Promise<unknown>>();
  const admitted = { files: 0, git: 0 };
  let closing: Promise<void> | undefined;
  let port = 0;
  type Route = keyof typeof WORKER_ROUTES;
  const endpoint = (path: Route) => `http://127.0.0.1:${port}${WORKER_ROUTES[path]}`;
  const instance = randomBytes(WORKER_IDENTITY_BYTES.instance).toString('hex');
  const secret = randomBytes(WORKER_IDENTITY_BYTES.secret).toString('hex');
  const exited = () => {
    controller.abort(new AppError(transportErrors.workerClosed, 503));
  };
  void child.done.then(exited, exited);
  child.stdin?.on('error', exited);
  child.stdout?.on('error', exited);
  // Drain post-handshake stdout so malformed or unsolicited output cannot deadlock shutdown.
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      controller.abort(new AppError(transportErrors.workerClosed, 503));
      await Promise.allSettled([...pending]);
      if (child.stdin?.writable && !child.stdin.destroyed) {
        child.stdin.end(frame({ type: 'shutdown' }));
      }
      if (!(await child.waitForExit(AbortSignal.timeout(SHUTDOWN_GRACE_MS)))) {
        child.terminate();
        if (!(await child.waitForExit())) {
          throw new AppError(transportErrors.workerExitUnconfirmed, 503);
        }
      }
      await Promise.allSettled([child.done]);
    })());
  const request = async (
    path: Exclude<Route, 'cancel'>,
    body: unknown,
    caller: AbortSignal,
  ): Promise<unknown> => {
    if (signal.aborted) {
      signal.throwIfAborted();
    }
    const lane =
      body !== null &&
      typeof body === 'object' &&
      'operation' in body &&
      (body.operation === 'creationContext' ||
        body.operation === 'createDirectory' ||
        body.operation === 'inspectSource' ||
        body.operation === 'replaceRequirement' ||
        body.operation === 'putRequirement')
        ? 'git'
        : 'files';
    if (admitted[lane] >= MAX_IN_FLIGHT_PER_LANE) {
      throw new AppError(transportErrors.workerBusy, 429);
    }
    const requestId = randomBytes(WORKER_IDENTITY_BYTES.request).toString('hex');
    const requestSignal = AbortSignal.any([
      signal,
      caller,
      AbortSignal.timeout(config.requestTimeoutMs),
    ]);
    requestSignal.throwIfAborted();
    let cancellation: Promise<void> | undefined;
    const cancel = () => {
      if (path !== 'workspace' || signal.aborted) {
        return;
      }
      cancellation = fetch(endpoint('cancel'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, [REQUEST_ID_HEADER]: requestId },
        signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
      })
        .catch((cause: unknown) => {
          throw new AppError(transportErrors.workerCancelFailed, 503, { cause });
        })
        .then(async (response) => {
          await response.body?.cancel();
          if (!response.ok) {
            throw new AppError(transportErrors.workerCancelFailed, 503);
          }
        });
      // The request owner awaits this promise in finally; attach rejection handling immediately.
      void cancellation.catch(() => {});
    };
    requestSignal.addEventListener('abort', cancel, { once: true });
    admitted[lane]++;
    const work = (async () => {
      try {
        const response = await fetch(endpoint(path), {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
            [REQUEST_ID_HEADER]: requestId,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: requestSignal,
        });
        const value = await readResponse(
          response,
          body !== null &&
            typeof body === 'object' &&
            'operation' in body &&
            body.operation === 'readImage'
            ? IMAGE_WIRE_LIMIT
            : JSON_RESPONSE_BYTES,
          'worker',
        );
        caller.throwIfAborted();
        return value;
      } catch (cause) {
        caller.throwIfAborted();
        signal.throwIfAborted();
        if (cause instanceof AppError) throw cause;
        if (requestSignal.aborted)
          throw new AppError(transportErrors.workerTimeout, 504, { cause });
        throw new AppError(transportErrors.workerUnavailable, 502, { cause });
      } finally {
        requestSignal.removeEventListener('abort', cancel);
        try {
          await cancellation;
        } finally {
          admitted[lane]--;
        }
      }
    })();
    pending.add(work);
    try {
      return await work;
    } finally {
      pending.delete(work);
    }
  };
  try {
    if (!child.stdin || !child.stdout) {
      throw new AppError(transportErrors.workerPipeMissing, 503);
    }
    const ready = readPrivateFrame(child.stdout, startup);
    child.stdin.write(
      frame({
        type: 'start',
        version: PROTOCOL_VERSION,
        instance,
        secret,
        database,
        openVikingWorker,
      }),
    );
    const message = record(await ready);
    child.stdout.resume();
    if (
      message.type !== 'ready' ||
      message.instance !== instance ||
      message.version !== PROTOCOL_VERSION ||
      message.bundle_version !== pkg.version ||
      typeof message.port !== 'number' ||
      !Number.isInteger(message.port) ||
      message.port < 1 ||
      message.port > 65535
    ) {
      throw new AppError(transportErrors.workerHandshakeInvalid, 503);
    }
    port = message.port;
    const probe = record(await request('ready', undefined, startup));
    if (
      probe.instance !== instance ||
      probe.version !== PROTOCOL_VERSION ||
      probe.bundle_version !== pkg.version
    ) {
      throw new AppError(transportErrors.workerHandshakeInvalid, 503);
    }
    return {
      agentJobs: (body: unknown, caller: AbortSignal) => request('agentJobs', body, caller),
      request: (body: unknown, caller: AbortSignal) => request('workspace', body, caller),
      openViking: (body: unknown, caller: AbortSignal) => request('openviking', body, caller),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
