import { startCapabilities, type StartCapability } from '../../shared/delegation';
import type { Services } from '../execution/activation';

/** Backend-advertised flags never grant access to local DevDoc resources. */
export function inspectProvider(provider: ReturnType<Services['subagents']['getProvider']>) {
  const capabilities: StartCapability[] = [];
  if (!provider) return { status: 'missing' as const, capabilities };
  // Local continuation takes precedence over start even for hybrid providers.
  if (
    provider.inheritsParentContext !== false ||
    provider.continuable === true ||
    typeof provider.start !== 'function'
  )
    return { status: 'incompatible' as const, capabilities };
  for (const key of startCapabilities)
    if (provider.capabilities[key] === true) capabilities.push(key);
  return { status: 'available' as const, provider, capabilities };
}

export type DelegationRequirement =
  | 'text'
  | 'workspaceCwd'
  | 'skill'
  | 'readers'
  | 'tools'
  | 'toolGuard'
  | StartCapability;

/** Optional DSH startup flags never imply that a provider can consume task-scoped tools. */
export function supportsRequirements(
  required: readonly DelegationRequirement[],
  scoped = false,
  agentOptions = false,
) {
  return (
    new Set(required).size === required.length &&
    required.includes('text') &&
    required.includes('workspaceCwd') &&
    (required.length === 2 || required.includes('toolGuard')) &&
    required.every(
      (item) =>
        item === 'text' ||
        item === 'workspaceCwd' ||
        (scoped &&
          (item === 'skill' ||
            item === 'readers' ||
            item === 'tools' ||
            item === 'toolGuard' ||
            (item === 'agentOptions' && agentOptions))),
    )
  );
}

export function scopedBridge(provider: ReturnType<Services['subagents']['getProvider']>) {
  const bridge = provider?.devDoc;
  return bridge?.version === 1 && typeof bridge.dispatch === 'function' ? bridge : undefined;
}
