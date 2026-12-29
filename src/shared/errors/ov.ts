import { workspaceErrors } from './workspace';
import { transportErrors } from './transport';
import { modelBridgeErrors } from './modelBridge';

export const workerOvErrors = {
  auth: 'OV_AUTH',
  branchDateRequired: 'OV_BRANCH_DATE_REQUIRED',
  busy: 'OV_BUSY',
  configInvalid: 'OV_CONFIG_INVALID',
  configPathInvalid: 'OV_CONFIG_PATH_INVALID',
  configWriteFailed: 'OV_CONFIG_WRITE_FAILED',
  conflict: 'OV_CONFLICT',
  destinationInvalid: 'OV_DESTINATION_INVALID',
  embeddingDimensionMismatch: 'OV_EMBEDDING_DIMENSION_MISMATCH',
  generalModelUnavailable: 'OV_GENERAL_MODEL_UNAVAILABLE',
  identityMismatch: 'OV_IDENTITY_MISMATCH',
  indexFailed: 'OV_INDEX_FAILED',
  interrupted: 'OV_INTERRUPTED',
  invalidResponse: 'OV_INVALID_RESPONSE',
  invalidState: 'OV_INVALID_STATE',
  modelConfigRequired: 'OV_MODEL_CONFIG_REQUIRED',
  modelHttpFailed: 'OV_MODEL_HTTP_FAILED',
  modelNetworkFailed: 'OV_MODEL_NETWORK_FAILED',
  modelResponseInvalid: 'OV_MODEL_RESPONSE_INVALID',
  modelResponseTooLarge: 'OV_MODEL_RESPONSE_TOO_LARGE',
  modelTimeout: 'OV_MODEL_TIMEOUT',
  notInstalled: 'OV_NOT_INSTALLED',
  notReady: 'OV_NOT_READY',
  originalMismatch: 'OV_ORIGINAL_MISMATCH',
  portInUse: 'OV_PORT_IN_USE',
  processExited: 'OV_PROCESS_EXITED',
  processFailed: 'OV_PROCESS_FAILED',
  processTimeout: 'OV_PROCESS_TIMEOUT',
  pythonNotFound: 'OV_PYTHON_NOT_FOUND',
  pythonPathInvalid: 'OV_PYTHON_PATH_INVALID',
  receiptFailed: 'OV_RECEIPT_FAILED',
  remoteNotFile: 'OV_REMOTE_NOT_FILE',
  remoteStartForbidden: 'OV_REMOTE_START_FORBIDDEN',
  removeFailed: 'OV_REMOVE_FAILED',
  responseTooLarge: 'OV_RESPONSE_TOO_LARGE',
  staleAttempt: 'OV_STALE_ATTEMPT',
  startTimeout: 'OV_START_TIMEOUT',
  stopFailed: 'OV_STOP_FAILED',
  storage: 'OV_STORAGE',
  targetChanged: 'OV_TARGET_CHANGED',
  taskFailed: 'OV_TASK_FAILED',
  timeout: 'OV_TIMEOUT',
  unavailable: 'OV_UNAVAILABLE',
  upstream: 'OV_UPSTREAM',
  versionInvalid: 'OV_VERSION_INVALID',
  sourceUnavailable: 'OV_SOURCE_UNAVAILABLE',
} as const;

export const ovErrors = {
  ...workerOvErrors,
  existingConfigInvalid: 'OV_EXISTING_CONFIG_INVALID',
  existingConfigPathInvalid: 'OV_EXISTING_CONFIG_PATH_INVALID',
  existingConfigTooLarge: 'OV_EXISTING_CONFIG_TOO_LARGE',
  existingConfigUnreadable: 'OV_EXISTING_CONFIG_UNREADABLE',
  configAccessDenied: 'OV_CONFIG_ACCESS_DENIED',
  configKeyRequired: 'OV_CONFIG_KEY_REQUIRED',
  configurationPartial: 'OV_CONFIGURATION_PARTIAL',
  managedRequired: 'OV_MANAGED_REQUIRED',
  runtimeBusy: 'OV_RUNTIME_BUSY',
  notConfigured: 'OV_NOT_CONFIGURED',
} as const;

const serviceCodes = new Set<string>([
  ...Object.values(ovErrors),
  ...Object.values(modelBridgeErrors),
  workspaceErrors.fileChanged,
  workspaceErrors.fileTooLarge,
  workspaceErrors.gitChanged,
  workspaceErrors.invalidPath,
  transportErrors.invalidInput,
]);

/** Never treat an unknown service code as a translation key. */
export function serviceError(value: string): string {
  return serviceCodes.has(value) ? value : ovErrors.invalidResponse;
}
