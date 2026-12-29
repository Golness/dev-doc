import { MAX_SEGMENT_BYTES } from './branch';
import { settingsErrors } from './errors/settings';
import { mergeOpenViking, parseOpenVikingDraft, type OpenVikingSecret } from './openviking';
import { parseAgentModel, sameAgentModel, type AgentModel } from './agentModels';
import {
  isDelegationProvider,
  parseExtraBackends,
  type DelegationBackend,
  type DelegationProvider,
} from './delegation';
import { AppError } from './errors';
import {
  parsePrompts,
  parsePromptExecutions,
  type Prompts,
  type PromptExecutions,
} from './prompts';

export const settingsBounds = {
  requestTimeoutMs: { min: 1000, max: 15_000, default: 15_000 },
  startupTimeoutMs: { min: 1000, max: 30_000, default: 10_000 },
} as const;

export interface HostConfig {
  prompts?: Prompts;
  promptExecutions?: PromptExecutions;
  openViking?: OpenVikingSecret;
  defaultUsername?: string;
  /** Omit to follow the current DSH deployment default. */
  subagentModel?: AgentModel;
  /** Explicit selection for manual external agent diagnostics. */
  delegationProvider?: DelegationProvider;
  /** Maintained by the deployment only. Never writable through saveSettings. */
  delegationBackends?: DelegationBackend[];
  /** Trusted absolute script configuration allowed for the workspace's @env selector. */
  standardsConfigFile?: string;
  /** Per-call deadline in milliseconds: 1,000–15,000; defaults to 15,000. */
  requestTimeoutMs: number;
  /** Handshake deadline in milliseconds: 1,000–30,000; defaults to 10,000. */
  startupTimeoutMs: number;
}

/**
 * Parse a complete deployment configuration; omitted fields use defaults, never prior values.
 * Reject unknown keys, non-object inputs and invalid deadlines with INVALID_CONFIG before
 * startup effects. Protocol sizes, admission caps and cleanup budgets stay invariant.
 */
export function parseConfig(input: unknown): HostConfig {
  if (
    input !== undefined &&
    (typeof input !== 'object' || input === null || Array.isArray(input))
  ) {
    throw new AppError(settingsErrors.invalidConfig);
  }
  const value = input === undefined ? {} : (input as Record<string, unknown>);
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'requestTimeoutMs',
          'startupTimeoutMs',
          'defaultUsername',
          'openViking',
          'subagentModel',
          'delegationProvider',
          'delegationBackends',
          'standardsConfigFile',
          'prompts',
          'promptExecutions',
        ].includes(key),
    )
  ) {
    throw new AppError(settingsErrors.invalidConfig);
  }
  const deadline = (key: keyof typeof settingsBounds): number => {
    const { default: fallback, min, max: maximum } = settingsBounds[key];
    const candidate = value[key] === undefined ? fallback : value[key];
    if (
      typeof candidate !== 'number' ||
      !Number.isInteger(candidate) ||
      candidate < min ||
      candidate > maximum
    ) {
      throw new AppError(settingsErrors.invalidConfig);
    }
    return candidate;
  };
  const { delegationProvider, standardsConfigFile } = value;
  if (
    standardsConfigFile !== undefined &&
    (typeof standardsConfigFile !== 'string' ||
      !/^(?:[a-z]:[\\/]|\/)[^\0\r\n]+\.json$/i.test(standardsConfigFile) ||
      standardsConfigFile.split(/[\\/]/).includes('..'))
  )
    throw new AppError(settingsErrors.invalidConfig);
  if (delegationProvider !== undefined && !isDelegationProvider(delegationProvider))
    throw new AppError(settingsErrors.invalidConfig);
  const username = value.defaultUsername;
  if (username !== undefined && typeof username !== 'string')
    throw new AppError(settingsErrors.invalidConfig);
  const name = username?.trim();
  if (
    name &&
    (new TextEncoder().encode(name).length > MAX_SEGMENT_BYTES ||
      /^\x2e|[\\/:*?"<>|\u0000-\u001f]|\.$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name))
  )
    throw new AppError(settingsErrors.invalidUsername);
  return {
    ...(name ? { defaultUsername: name } : {}),
    ...(standardsConfigFile ? { standardsConfigFile } : {}),
    ...(delegationProvider ? { delegationProvider } : {}),
    ...(value.delegationBackends === undefined
      ? {}
      : { delegationBackends: parseExtraBackends(value.delegationBackends) }),
    ...(value.prompts === undefined ? {} : { prompts: parsePrompts(value.prompts) }),
    ...(value.promptExecutions === undefined
      ? {}
      : { promptExecutions: parsePromptExecutions(value.promptExecutions) }),
    ...(value.subagentModel === undefined
      ? {}
      : { subagentModel: parseAgentModel(value.subagentModel) }),
    ...(value.openViking === undefined
      ? {}
      : { openViking: mergeOpenViking(parseOpenVikingDraft(value.openViking)) }),
    requestTimeoutMs: deadline('requestTimeoutMs'),
    startupTimeoutMs: deadline('startupTimeoutMs'),
  };
}

/** UI writes require complete values; defaults cannot mask missing fields. */
export function parseSettings(input: unknown): HostConfig {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new AppError(settingsErrors.invalidConfig);
  }
  const value = input as Record<string, unknown>;
  if (
    value.openViking !== undefined ||
    value.delegationBackends !== undefined ||
    value.standardsConfigFile !== undefined
  )
    throw new AppError(settingsErrors.invalidConfig);
  if (value.requestTimeoutMs === undefined || value.startupTimeoutMs === undefined) {
    throw new AppError(settingsErrors.invalidConfig);
  }
  return parseConfig(value);
}

export function sameSettings(left: HostConfig, right: HostConfig): boolean {
  return (
    sameAgentModel(left.subagentModel, right.subagentModel) &&
    left.delegationProvider === right.delegationProvider &&
    JSON.stringify(left.prompts ?? {}) === JSON.stringify(right.prompts ?? {}) &&
    JSON.stringify(left.promptExecutions ?? {}) === JSON.stringify(right.promptExecutions ?? {}) &&
    left.defaultUsername === right.defaultUsername &&
    left.requestTimeoutMs === right.requestTimeoutMs &&
    left.startupTimeoutMs === right.startupTimeoutMs
  );
}
