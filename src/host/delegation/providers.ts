import { officialEntry, type OfficialScope, type OfficialBinding } from './officialCodex';
import type { Services } from '../execution/activation';
import {
  approvedBackend,
  defaultBackends,
  type DelegationProvider,
  type DelegationOption,
} from '../../shared/delegation';
import type { HostConfig } from '../../shared/settings';
import { inspectProvider, scopedBridge } from './capabilities';

/** Resolve deployment-approved names through DSH's public lookup, never its private registry. */
export class DelegationCatalog {
  constructor(
    private readonly ctx: Services,
    private readonly config: Pick<HostConfig, 'delegationBackends'>,
  ) {}

  private runtime?: OfficialScope;
  attach(scope: OfficialScope) {
    this.runtime = scope;
    scope.effect(() => () => {
      if (this.runtime === scope) this.runtime = undefined;
    });
  }
  official(name: DelegationProvider): OfficialBinding | undefined {
    const scope = this.runtime;
    if (name !== 'codex' || !scope) return;
    const source = officialEntry(scope);
    if (!source) return;
    const { module, settings, fiber, entry } = source;
    return {
      scope,
      module,
      settings: settings && typeof settings === 'object' ? settings : {},
      current: () => {
        if (this.runtime !== scope) return false;
        const live = officialEntry(scope);
        return (
          live?.entry === entry &&
          live.module === module &&
          live.fiber === fiber &&
          live.settings === settings
        );
      },
    };
  }
  private entries() {
    return [...defaultBackends, ...(this.config.delegationBackends ?? [])];
  }

  allows(name: DelegationProvider) {
    return approvedBackend(name, this.config.delegationBackends);
  }

  inspect(name: DelegationProvider) {
    return inspectProvider(this.ctx.subagents.getProvider(name));
  }

  list(): DelegationOption[] {
    return this.entries().map(({ provider, label }) => {
      const inspected = this.inspect(provider);
      const { status, capabilities } = inspected;
      const scoped =
        inspected.status === 'available' &&
        (scopedBridge(inspected.provider) || this.official(provider));
      return {
        provider,
        label,
        status,
        capabilities,
        ...(scoped ? { scoped: true as const } : {}),
      };
    });
  }
}
