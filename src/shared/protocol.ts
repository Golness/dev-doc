/** Versioned TypeScript view of the Host/Worker wire contract. */

export const PROTOCOL_VERSION = 42 as const;

/** Fixed wire budgets and routes. Keep these independent of user-controlled overrides. */
export const WORKER_ROUTES = {
  ready: '/internal/v1/ready',
  workspace: '/internal/v1/workspace',
  cancel: '/internal/v1/cancel',
  openviking: '/internal/v1/openviking',
  agentJobs: '/internal/v1/agent-jobs',
} as const;
export const WORKER_IDENTITY_BYTES = { instance: 16, secret: 32, request: 16 } as const;
export const MAX_WORKSPACE_FIELD_BYTES = 4096;
export const REQUEST_ID_HEADER = 'x-devdoc-request-id';
export const HOST_API_PATH = '/dev-doc/api';
export const JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DOCUMENT_TEXT_BYTES = 256 * 1024;
export const MAX_WORKSPACES = 1024;

// Outer deadlines must leave room for dispatch and cleanup after the inner operation.
export const HOST_REQUEST_TIMEOUT_MS = 20_000;
export const MAX_PROBE_MS = 120_000;
export const PROBE_STREAM_TIMEOUT_MS = MAX_PROBE_MS + 15_000;
export const MAX_YUNXIAO_MS = 180_000;
export const YUNXIAO_REQUEST_TIMEOUT_MS = MAX_YUNXIAO_MS + 5_000;
