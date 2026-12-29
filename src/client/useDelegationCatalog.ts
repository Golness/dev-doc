import { delegationProviders, type DelegationProvider } from '../shared/delegation';
import { agentErrors } from '../shared/errors/agent';
import type { Api } from './api';
import type { Translate } from './locale';
import { useSettingsCatalog } from './useSettingsCatalog';

export function useDelegationCatalog(api: Api, t: Translate, value?: DelegationProvider) {
  const { catalog, loading, failed, refresh } = useSettingsCatalog(api.delegationProviders);
  const providers = failed ? [] : (catalog ?? []);
  const available = providers.filter((item) => item.status === 'available');
  const selected = available.find((item) => item.provider === value);
  const hint = loading
    ? t('loading')
    : failed
      ? t('delegationReadFailed')
      : !available.length
        ? t('delegationNone')
        : value && !selected
          ? t(agentErrors.delegationUnavailable)
          : '';
  const options = [
    ...providers.map(({ provider, label, status }) => ({
      value: provider,
      label:
        (delegationProviders.some((name) => name === provider) ? label : label + ' · ' + provider) +
        (status === 'available' ? '' : ' · ' + t('delegation_' + status)),
      disabled: status !== 'available',
    })),
  ];
  return { available, selected, loading, failed, refresh, hint, options };
}
