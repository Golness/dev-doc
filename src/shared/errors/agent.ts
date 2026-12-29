export const workerAgentErrors = {
  invalid: 'AGENT_INVALID',
  busy: 'AGENT_BUSY',
  missing: 'AGENT_MISSING',
  conflict: 'AGENT_CONFLICT',
  storage: 'AGENT_STORAGE',
} as const;

export const agentErrors = {
  skillUnavailable: 'AGENT_SKILL_UNAVAILABLE',
  skillCatalog: 'AGENT_SKILL_CATALOG',
  cleanup: 'AGENT_CLEANUP',
  ...workerAgentErrors,
  testStream: 'AGENT_TEST_STREAM',
  parent: 'AGENT_PARENT',
  response: 'AGENT_RESPONSE',
  recipeUnavailable: 'AGENT_RECIPE_UNAVAILABLE',
  scope: 'AGENT_SCOPE',
  unavailable: 'AGENT_UNAVAILABLE',
  draining: 'AGENT_DRAINING',
  testUnavailable: 'AGENT_TEST_UNAVAILABLE',
  testBusy: 'AGENT_TEST_BUSY',
  delegationUnavailable: 'AGENT_DELEGATION_UNAVAILABLE',
  catalogUnavailable: 'AGENT_CATALOG_UNAVAILABLE',
  modelUnavailable: 'AGENT_MODEL_UNAVAILABLE',
  testParent: 'AGENT_TEST_PARENT',
  testCleanup: 'AGENT_TEST_CLEANUP',
  testStopped: 'AGENT_TEST_STOPPED',
  testFailed: 'AGENT_TEST_FAILED',
} as const;

export const runErrors = {
  reviewRejected: 'REVIEW_REJECTED',
  reviewIncomplete: 'REVIEW_INCOMPLETE',
  codingRejected: 'CODING_REJECTED',
  codingScope: 'CODING_SCOPE',
  codingMissing: 'CODING_MISSING',
  codingFormat: 'CODING_FORMAT',
  malformedPlan: 'TASK_PLAN_FORMAT',
  planEvidence: 'TASK_PLAN_EVIDENCE',
  stalePlan: 'TASK_PLAN_STALE',
  traceSave: 'TRACE_SAVE_FAILED',
  emptySource: 'SOLUTION_NO_SOURCE',
  staleSolution: 'SOLUTION_STALE',
  missingEvidence: 'SOLUTION_EVIDENCE',
  missingRules: 'SOLUTION_RULES',
  malformedSolution: 'SOLUTION_FORMAT',
  executionTimeout: 'EXECUTION_TIMEOUT',
  startFailed: 'START_FAILED',
  startTimeout: 'START_TIMEOUT',
  startTemporary: 'START_TEMPORARY',
  executionFailed: 'EXECUTION_FAILED',
  busy: 'BUSY',
  closed: 'CLOSED',
  modelFailed: 'MODEL_FAILED',
  reasoningLoop: 'REASONING_LOOP',
  backendAborted: 'BACKEND_ABORTED',
  refused: 'BACKEND_REFUSED',
  maxTokens: 'MAX_TOKENS',
  providerChanged: 'PROVIDER_CHANGED',
  permissionDenied: 'BACKEND_PERMISSION_DENIED',
  outputLimit: 'OUTPUT_LIMIT',
  emptyResult: 'EMPTY_RESULT',
  invalidCall: 'INVALID_CALL',
  policyDenied: 'POLICY_DENIED',
  invalidOutput: 'INVALID_OUTPUT',
} as const;

export const jobErrors = {
  cleanupUnknown: 'CLEANUP_UNKNOWN',
  failed: 'FAILED',
  disconnected: 'DISCONNECTED',
} as const;

const agentCodes = new Set<string>([
  ...Object.values(runErrors),
  ...Object.values(agentErrors),
  jobErrors.cleanupUnknown,
  jobErrors.failed,
]);

/** An unknown job or probe result remains a failure, without exposing arbitrary text. */
export function agentFailure(code: string): string {
  return agentCodes.has(code) ? code : jobErrors.failed;
}
