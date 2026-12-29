import * as React from 'react';
import type { DelegationProvider } from '../shared/delegation';
import { AgentProbe } from './AgentProbe';
import { ActionBar } from './ActionBar';
import { Button } from './Controls';
import { FieldHelp } from './FieldHelp';
import { Select } from './Select';
import type { Api } from './api';
import type { Translate } from './locale';
import { useDelegationCatalog } from './useDelegationCatalog';
import css from './settings.module.css';

export function DelegationFields({
  api,
  workspaceId,
  value,
  onChange,
  busy,
  t,
}: {
  api: Api;
  workspaceId: string;
  value?: DelegationProvider;
  onChange: (value?: DelegationProvider) => void;
  busy: boolean;
  t: Translate;
}) {
  const id = React.useId();
  const { available, selected, loading, failed, refresh, hint, options } = useDelegationCatalog(
    api,
    t,
    value,
  );
  return (
    <>
      <div className={css.field}>
        <div className={css.title}>
          <label htmlFor={id}>{t('delegationBackend')}</label>
          <FieldHelp
            id={id + '-help'}
            label={t('settingHelp', { field: t('delegationBackend') })}
            text={t('delegationBackendHint')}
          />
        </div>
        <div className={css.probe}>
          <ActionBar
            placement="row"
            leading={
              <Select
                id={id}
                label={t('delegationBackend')}
                t={t}
                value={value ?? ''}
                placeholder={value ?? t('delegationUnset')}
                options={[{ value: '', label: t('delegationUnset') }, ...options]}
                disabled={busy || loading || (failed && !value)}
                onChange={(key) => {
                  const item = available.find(({ provider }) => provider === key);
                  if (!key || item) onChange(item?.provider);
                }}
              />
            }
          >
            <Button variant="outline" tone="neutral" disabled={busy || loading} onClick={refresh}>
              {t('delegationRefresh')}
            </Button>
          </ActionBar>
          {hint && <span role="status">{hint}</span>}
          {selected && (
            <div className={css.backendInfo}>
              <div>{t('delegationAccess')}</div>
              <div>
                {selected.capabilities.length
                  ? t('delegationFlags', { options: selected.capabilities.join(', ') })
                  : t('delegationNoOptions')}
              </div>
            </div>
          )}
        </div>
      </div>
      <AgentProbe
        mode="delegation"
        workspaceId={workspaceId}
        api={api}
        input={selected ? { workspaceId, provider: selected.provider } : undefined}
        disabled={busy || loading || !selected}
        t={t}
      />
    </>
  );
}
