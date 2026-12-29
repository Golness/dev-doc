/** Local lifecycle and policy failures. These identifiers do not authorize public responses. */
export const agentDiagnostics = {
  missingTool: 'AGENT_TOOL',
  toolDenied: 'AGENT_TOOL_DENIED',
  invalidLimit: 'AGENT_LIMIT',
  cleanupUnconfirmed: 'AGENT_CLEANUP_UNCONFIRMED',
  catalogLimit: 'CATALOG_LIMIT',
  settlementUnconfirmed: 'AGENT_SETTLEMENT_UNCONFIRMED',
  queueUnavailable: 'AGENT_QUEUE_UNAVAILABLE',
  unknownRecipe: 'UNKNOWN_RECIPE',
} as const;
