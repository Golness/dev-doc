export const workerTransportErrors = {
  notFound: 'NOT_FOUND',
  workerUnauthorized: 'WORKER_UNAUTHORIZED',
  invalidInput: 'INVALID_INPUT',
  workerBusy: 'WORKER_BUSY',
  operationCancelled: 'OPERATION_CANCELLED',
  workerClosed: 'WORKER_CLOSED',
} as const;

export const transportErrors = {
  ...workerTransportErrors,
  invalidResponse: 'INVALID_RESPONSE',
  invalidFrame: 'INVALID_FRAME',
  responseTooLarge: 'RESPONSE_TOO_LARGE',
  workerBinaryInvalid: 'WORKER_BINARY_INVALID',
  workerExitUnconfirmed: 'WORKER_EXIT_UNCONFIRMED',
  workerCancelFailed: 'WORKER_CANCEL_FAILED',
  workerPipeMissing: 'WORKER_PIPE_MISSING',
  workerHandshakeInvalid: 'WORKER_HANDSHAKE_INVALID',
  requestAborted: 'REQUEST_ABORTED',
  inputTooLarge: 'INPUT_TOO_LARGE',
  methodNotAllowed: 'METHOD_NOT_ALLOWED',
  operationFailed: 'OPERATION_FAILED',
  pluginClosed: 'PLUGIN_CLOSED',
  forbidden: 'FORBIDDEN',
  workerUnknownError: 'WORKER_UNKNOWN_ERROR',
  workerUnavailable: 'WORKER_UNAVAILABLE',
  workerTimeout: 'WORKER_TIMEOUT',
} as const;
