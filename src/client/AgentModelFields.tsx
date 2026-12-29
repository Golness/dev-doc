import { agentErrors } from '../shared/errors/agent';
import * as React from 'react';
import type { Api } from './api';
import type { Translate } from './locale';
import { findModel, routeKey, type AgentModel } from '../shared/agentModels';
import { useSettingsCatalog } from './useSettingsCatalog';
import { AgentProbe } from './AgentProbe';
import { Select } from './Select';
import { FieldHelp } from './FieldHelp';
import { Button } from './Controls';
import css from './settings.module.css';

/** The catalog is optional. Model discovery must not block edits to unrelated settings. */
export function AgentModelFields({
  workspaceId,
  api,
  t,
  value,
  onChange,
  busy,
}: {
  workspaceId: string;
  api: Api;
  t: Translate;
  value?: AgentModel;
  onChange: (value?: AgentModel) => void;
  busy: boolean;
}) {
  const id = React.useId();
  const { catalog, loading, failed, refresh } = useSettingsCatalog(api.agentModels);
  const selection = value ?? catalog?.default;
  const route = catalog && selection && findModel(catalog, selection);
  const effortId = selection?.reasoningEffort ?? route?.defaultEffort;
  const efforts = route?.efforts ?? [];
  const missing =
    !!catalog &&
    !!selection &&
    (!route || (effortId !== undefined && !efforts.some((e) => e.id === effortId)));
  const disabled = busy || loading;
  const modelOptions = [...(catalog?.models ?? [])]
    .sort((a, b) => a.providerName.localeCompare(b.providerName))
    .map((m) => ({
      group: m.providerName,
      value: routeKey(m),
      label: m.name + ' · ' + m.providerName,
      title: m.name + ' · ' + m.providerName + ' (' + m.provider + '/' + m.model + ')',
    }));
  const defaultModel = catalog && findModel(catalog, catalog.default);
  modelOptions.unshift({
    group: '',
    value: '',
    label: t('agentFollow') + (defaultModel ? ' · ' + defaultModel.name : ''),
    title:
      t('agentFollow') +
      (defaultModel ? ' · ' + defaultModel.name + ' · ' + defaultModel.providerName : ''),
  });
  const modelHint = value ? value.model + ' · ' + value.provider : t('agentFollow');
  const effortOptions = efforts.map((e) => ({ value: e.id, label: e.name }));
  if (route && efforts.length && !route.defaultEffort)
    effortOptions.unshift({ value: '', label: t('agentAdapterDefault') });
  const hint = loading
    ? t('loading')
    : failed
      ? t(agentErrors.catalogUnavailable)
      : !catalog?.models.length
        ? t('agentNoModels')
        : missing
          ? t(agentErrors.modelUnavailable)
          : catalog.partial
            ? t('agentPartial')
            : '';
  return (
    <>
      <div className={css.field}>
        <div className={css.title}>
          <label htmlFor={id + '-model'}>{t('agentModel')}</label>
          <FieldHelp
            id={id + '-help'}
            label={t('settingHelp', { field: t('agentModel') })}
            text={t('agentModelHint')}
          />
        </div>
        <div className={css.control + ' ' + css.modelControl}>
          <Select
            searchable
            id={id + '-model'}
            label={t('agentModel')}
            t={t}
            value={routeKey(value)}
            options={modelOptions}
            placeholder={modelHint}
            disabled={disabled || (!value && !catalog?.models.length)}
            onChange={(key) => {
              const selected = catalog?.models.find((m) => routeKey(m) === key);
              if (!key) onChange(undefined);
              else if (selected)
                onChange({
                  provider: selected.provider,
                  model: selected.model,
                  ...(selected.defaultEffort ? { reasoningEffort: selected.defaultEffort } : {}),
                });
            }}
          />
        </div>
      </div>
      <div className={css.field}>
        <div className={css.title}>
          <label htmlFor={id + '-effort'}>{t('agentEffort')}</label>
          <FieldHelp
            id={id + '-effort-help'}
            label={t('settingHelp', { field: t('agentEffort') })}
            text={t('agentEffortHint')}
          />
        </div>
        <div className={css.control + ' ' + css.modelControl}>
          <Select
            id={id + '-effort'}
            label={t('agentEffort')}
            t={t}
            value={effortId ?? ''}
            options={effortOptions}
            disabled={disabled || !value || !efforts.length}
            placeholder={
              effortId ??
              (route && !efforts.length ? t('agentUnsupported') : t('agentAdapterDefault'))
            }
            onChange={(key) => {
              if (value)
                onChange({
                  model: value.model,
                  provider: value.provider,
                  ...(key ? { reasoningEffort: key } : {}),
                });
            }}
          />
        </div>
      </div>
      {hint && (
        <div className={css.modelStatus}>
          <div role="status">{hint}</div>
          {!loading && (
            <Button variant="outline" tone="neutral" disabled={busy} onClick={refresh}>
              {t('refresh')}
            </Button>
          )}
        </div>
      )}
      <AgentProbe
        key={JSON.stringify([workspaceId, selection, effortId])}
        api={api}
        input={
          selection && route && !missing
            ? {
                workspaceId,
                selection: {
                  provider: selection.provider,
                  model: selection.model,
                  reasoningEffort: effortId,
                },
              }
            : undefined
        }
        disabled={loading || failed || busy}
        t={t}
      />
    </>
  );
}
