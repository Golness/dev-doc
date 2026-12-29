import { AppError } from './errors';
import { agentErrors } from './errors/agent';
import { settingsErrors } from './errors/settings';

/** DSH registration names only. Executables and credentials stay with the backend. */
export const delegationProviders = ['codex', 'claude-code', 'acp'] as const;
type Builtin = (typeof delegationProviders)[number];
declare const registration: unique symbol;
export type DelegationProvider = Builtin | (string & { readonly [registration]: true });
export interface DelegationBackend {
  provider: DelegationProvider;
  label: string;
}
export const defaultBackends: readonly DelegationBackend[] = [
  { provider: 'codex', label: 'Codex' },
  { provider: 'claude-code', label: 'Claude Code' },
  { provider: 'acp', label: 'ACP' },
];
const MAX_EXTRA_BACKENDS = 32;
export function approvedBackend(
  name: DelegationProvider,
  extra: readonly DelegationBackend[] = [],
) {
  return (
    delegationProviders.some((key) => key === name) || extra.some((item) => item.provider === name)
  );
}
export const startCapabilities = ['agentOptions', 'agentPreset', 'depthLimit'] as const;
export type StartCapability = (typeof startCapabilities)[number];
export interface DelegationOption extends DelegationBackend {
  status: 'available' | 'missing' | 'incompatible';
  /** An official instance or a per-activation bridge can deliver task tools and Skills. */
  scoped?: true;
  /** DSH start options advertised by the provider. DevDoc only sends plain text. */
  capabilities: StartCapability[];
}

/** Syntax only. The live Host catalog is the authority for dispatch. */
export function isDelegationProvider(value: unknown): value is DelegationProvider {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value) &&
    value !== 'spawn' &&
    value !== 'fork'
  );
}

function isBackend(value: unknown): value is DelegationBackend {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'provider' in value &&
    isDelegationProvider(value.provider) &&
    'label' in value &&
    typeof value.label === 'string' &&
    value.label.length <= 80 &&
    !!value.label &&
    value.label.trim() === value.label &&
    !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value.label)
  );
}

/** Only deployment configuration can extend the built-in registrations. */
export function parseExtraBackends(input: unknown): DelegationBackend[] {
  const invalid = () => new AppError(settingsErrors.invalidConfig);
  if (!Array.isArray(input) || input.length > MAX_EXTRA_BACKENDS) throw invalid();
  const seen = new Set<string>(delegationProviders);
  return input.map((item: unknown) => {
    if (!isBackend(item) || Object.keys(item).length !== 2 || seen.has(item.provider))
      throw invalid();
    seen.add(item.provider);
    return { provider: item.provider, label: item.label };
  });
}

export function parseDelegationProviders(input: unknown): DelegationOption[] {
  const invalid = () => new AppError(agentErrors.delegationUnavailable, 502);
  if (!Array.isArray(input) || input.length > delegationProviders.length + MAX_EXTRA_BACKENDS)
    throw invalid();
  const seen = new Set<DelegationProvider>();
  const entries = input.map((option: unknown): DelegationOption => {
    if (
      !isBackend(option) ||
      Object.keys(option).length !== ('scoped' in option ? 5 : 4) ||
      ('scoped' in option &&
        (option.scoped !== true || !('status' in option) || option.status !== 'available')) ||
      !('status' in option) ||
      !('capabilities' in option)
    )
      throw invalid();
    const { provider, label, status, capabilities } = option;
    if (
      seen.has(provider) ||
      !Array.isArray(capabilities) ||
      capabilities.length > startCapabilities.length ||
      (status !== 'available' && capabilities.length !== 0) ||
      (status !== 'available' && status !== 'missing' && status !== 'incompatible')
    )
      throw invalid();
    seen.add(provider);
    const flags = startCapabilities.filter((key) => capabilities.includes(key));
    if (flags.length !== capabilities.length) throw invalid();
    return {
      provider,
      label,
      status,
      capabilities: flags,
      ...('scoped' in option ? { scoped: true as const } : {}),
    };
  });
  if (!delegationProviders.every((provider) => seen.has(provider))) throw invalid();
  return entries;
}
