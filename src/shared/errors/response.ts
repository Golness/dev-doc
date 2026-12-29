/** Only declared identifiers cross HTTP. Never turn remote diagnostics into public messages. */
import { AppError } from '../errors';
import { workerTransportErrors, transportErrors } from './transport';
import { workerWorkspaceErrors, workspaceErrors } from './workspace';
import { workerAgentErrors, agentErrors, runErrors } from './agent';
import { workerOvErrors, ovErrors } from './ov';
import { yxErrors } from './yx';
import { settingsErrors } from './settings';
import { modelBridgeErrors } from './modelBridge';

const workerCodes = new Set<string>([
  ...Object.values(workerTransportErrors),
  ...Object.values(workerWorkspaceErrors),
  ...Object.values(workerAgentErrors),
  ...Object.values(workerOvErrors),
]);
const hostCodes = new Set<string>([
  ...Object.values(transportErrors),
  ...Object.values(workspaceErrors),
  ...Object.values(agentErrors),
  ...Object.values(runErrors),
  ...Object.values(ovErrors),
  ...Object.values(yxErrors),
  ...Object.values(settingsErrors),
  ...Object.values(modelBridgeErrors),
]);

/** Project only identifiers owned by this application, including when an adapter throws. */
export function publicFailure(cause: unknown, aborted: boolean): AppError {
  if (cause instanceof AppError && hostCodes.has(cause.code)) return cause;
  return new AppError(
    aborted ? transportErrors.requestAborted : transportErrors.operationFailed,
    aborted ? 499 : 500,
    { cause },
  );
}

export function responseError(input: unknown, status: number, source: 'worker' | 'host'): AppError {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !('error' in input) ||
    !Object.hasOwn(input, 'error') ||
    typeof input.error !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,63}$/.test(input.error)
  ) {
    return new AppError(transportErrors.invalidResponse, 502);
  }
  if (source === 'worker' && !workerCodes.has(input.error))
    return new AppError(transportErrors.workerUnknownError, 502);
  if (!hostCodes.has(input.error)) return new AppError(transportErrors.operationFailed, 502);
  return new AppError(input.error, status);
}
