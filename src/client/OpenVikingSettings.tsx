import { Skeleton } from './StateGuide';
import { SecretFieldInput } from './SecretFieldInput';
import { Notification, type NotificationNotice } from './Notification';
import { DoctorResults } from './DoctorResults';
import { SettingsFailure } from './SettingsFailure';
import { ovErrors } from '../shared/errors/ov';
import { DefaultsContext } from './DefaultsContext';
import * as React from 'react';
import { AppError } from '../shared/errors';
import { runtimePresentation } from './openvikingPresentation';
import { OpenVikingContext } from './OpenVikingContext';
import {
  MAX_OV_IDENTITY_BYTES,
  defaultOpenViking,
  type OpenVikingConfig,
  type OpenVikingDraft,
  type OpenVikingSettings as Snapshot,
  type OpenVikingCheck,
} from '../shared/openviking';
import {
  MODEL_NAME_MAX_BYTES,
  MAX_OV_FIELD_CHARS,
  MAX_OV_URL_BYTES,
  managementModes,
  modelSources,
  isManagementMode,
  isModelSource,
  MAX_OV_SECRET_BYTES,
  MAX_OV_PORT,
  MAX_EMBEDDING_DIMENSION,
  managedBaseUrl,
  defaultManagement,
  type ManagementConfig,
  type RuntimeStatus,
  type DoctorResult,
  type GeneralModel,
} from '../shared/openvikingManagement';
import { useNavigationLock } from './NavigationLockContext';
import { SettingsTabs, type SettingsTab } from './SettingsTabs';
import { Button, Input } from './Controls';
import { Select } from './Select';
import { ActionBar } from './ActionBar';
import { Modal, DiscardDialog } from './Modal';
import { errorText, isSettingsConflict } from './errors';
import type { Translate } from './locale';
import css from './settings.module.css';

function initialDraft(snapshot: Snapshot): OpenVikingConfig {
  // Missing management on an existing connection means an external service.
  return snapshot.configured
    ? snapshot.settings
    : {
        ...snapshot.settings,
        management: snapshot.settings.management ?? defaultManagement,
      };
}
const emptySecrets = { apiKey: '', embeddingApiKey: '', vlmApiKey: '' };
type SecretField = keyof typeof emptySecrets;

export function OpenVikingSettings({
  workspaceId,
  workspaceTitle,
  onChange,
  onClose,
  t,
}: {
  workspaceId: string;
  workspaceTitle: string;
  onChange: (tab: SettingsTab) => void;
  onClose: () => void;
  t: Translate;
}) {
  const { serviceMs, serviceAttempts } = React.useContext(DefaultsContext).polling;
  const api = React.useContext(OpenVikingContext);
  const report = useNavigationLock();
  const id = React.useId();
  const [baseline, setBaseline] = React.useState<Snapshot>();
  const [draft, setDraft] = React.useState<OpenVikingConfig>({ ...defaultOpenViking });
  const [secrets, setSecrets] = React.useState(emptySecrets);
  const [clearing, setClearing] = React.useState<Partial<Record<SecretField, boolean>>>({});
  const [operation, setOperation] = React.useState('loading');
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const [stale, setStale] = React.useState(false);
  const [runtime, setRuntime] = React.useState<RuntimeStatus>();
  const [models, setModels] = React.useState<GeneralModel[]>([]);
  const [modelsError, setModelsError] = React.useState('');
  const [runtimeError, setRuntimeError] = React.useState('');
  const [savedCheck, setSavedCheck] = React.useState<OpenVikingCheck>();
  const [doctor, setDoctor] = React.useState<DoctorResult>();
  const [discard, setDiscard] = React.useState<'close' | 'refresh'>();
  const [vlmSelected, setVlmSelected] = React.useState(false);
  const [revision, setRevision] = React.useState(0);
  const lifetime = React.useRef<AbortController>(undefined);
  const inFlight = React.useRef(false);
  const runtimePoll = React.useRef<AbortController>(undefined);
  const activeOperation = React.useRef<{ name: string; controller: AbortController }>(undefined);
  const busy = !!operation;
  const management: ManagementConfig = draft.management ?? { ...defaultManagement, mode: 'remote' };
  const dirty =
    !!baseline &&
    (JSON.stringify(draft) !== JSON.stringify(initialDraft(baseline)) ||
      Object.values(secrets).some(Boolean) ||
      Object.values(clearing).some(Boolean));
  React.useLayoutEffect(() => {
    report(
      dirty || busy
        ? {
            workspace: { id: workspaceId, title: workspaceTitle },
            feature: t('ovSettings'),
            resource: { kind: 'settings' },
            state: busy ? (operation === 'save' ? 'saving' : 'loading') : 'dirty',
          }
        : null,
    );
  }, [report, dirty, busy, operation, workspaceId, workspaceTitle, t]);

  async function readRuntime(signal: AbortSignal) {
    if (!api.runtime) return;
    try {
      const result = await api.runtime(signal);
      if (!signal.aborted) {
        setRuntime(result);
        setRuntimeError('');
      }
    } catch (cause) {
      if (!signal.aborted) setRuntimeError(errorText(cause, t));
    }
  }
  async function readModels(signal: AbortSignal) {
    if (!api.models) return;
    try {
      const result = await api.models(signal);
      if (!signal.aborted) {
        setModels(result);
        setModelsError('');
      }
    } catch (cause) {
      if (!signal.aborted) setModelsError(errorText(cause, t));
    }
  }
  function applySnapshot(result: Snapshot) {
    setStale(false);
    const vlm = result.settings.management?.vlm;
    setVlmSelected(!!(vlm?.model || vlm?.apiBase || vlm?.providerId || vlm?.source === 'custom'));
    setBaseline(result);
    setDraft(initialDraft(result));
    setSecrets(emptySecrets);
    setClearing({});
    setDoctor(undefined);
    setSavedCheck(undefined);
  }
  React.useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    inFlight.current = true;
    setOperation('loading');
    setError('');
    setBaseline(undefined);
    setRuntime(undefined);
    setRuntimeError('');
    setModels([]);
    setModelsError('');
    setSavedCheck(undefined);
    setDoctor(undefined);
    void (async () => {
      try {
        await refresh(controller.signal);
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorText(cause, t));
      } finally {
        if (!controller.signal.aborted) {
          inFlight.current = false;
          setOperation('');
        }
      }
    })();
    return () => controller.abort();
  }, [api, revision, workspaceId, t]);

  React.useEffect(() => {
    if (
      busy ||
      !runtime?.starting ||
      !api.runtime ||
      !baseline?.configured ||
      baseline.settings.management?.mode !== 'managed'
    )
      return;
    const readStatus = api.runtime;
    const controller = new AbortController();
    runtimePoll.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const poll = async () => {
      if (controller.signal.aborted) return;
      try {
        const result = await readStatus(controller.signal);
        if (controller.signal.aborted) return;
        if (!result.starting) {
          // Complete the saved connection probe before publishing the terminal snapshot.
          // Publishing it first would tear down this effect and abort its own probe.
          try {
            const status = await api.check(baseline.settings, controller.signal);
            if (!controller.signal.aborted) setSavedCheck(status);
          } catch (cause) {
            if (!controller.signal.aborted) setRuntimeError(errorText(cause, t));
          }
          if (!controller.signal.aborted) setRuntime(result);
          return;
        }
        setRuntime(result);
        setRuntimeError('');
        attempts += 1;
        // Bound both admission (one request) and total retries beyond the host's startup window.
        if (attempts >= serviceAttempts) {
          setRuntimeError(t(ovErrors.processTimeout));
          return;
        }
        timer = setTimeout(() => void poll(), serviceMs);
      } catch (cause) {
        if (!controller.signal.aborted) setRuntimeError(errorText(cause, t));
      }
    };
    timer = setTimeout(() => void poll(), serviceMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (runtimePoll.current === controller) runtimePoll.current = undefined;
    };
  }, [api, baseline, runtime?.starting, busy, t, serviceMs, serviceAttempts]);

  function invalidate() {
    setDoctor(undefined);
  }
  function update(next: OpenVikingConfig) {
    setDraft(next);
    invalidate();
  }
  function updateManagement(next: ManagementConfig) {
    update({
      ...draft,
      management: next,
      ...(next.mode === 'managed'
        ? {
            baseUrl: managedBaseUrl(next.port),
            authMode: 'identity',
          }
        : {}),
    });
  }
  function value(): OpenVikingDraft {
    return {
      ...draft,
      ...(management.mode !== 'remote'
        ? {}
        : clearing.apiKey
          ? { clearApiKey: true, authMode: 'identity' as const }
          : secrets.apiKey
            ? { apiKey: secrets.apiKey, authMode: 'apiKey' as const }
            : {}),
      ...(draft.management
        ? {
            management: {
              ...draft.management,
              ...(clearing.embeddingApiKey
                ? { clearEmbeddingApiKey: true }
                : secrets.embeddingApiKey
                  ? { embeddingApiKey: secrets.embeddingApiKey }
                  : {}),
              ...(clearing.vlmApiKey
                ? { clearVlmApiKey: true }
                : secrets.vlmApiKey
                  ? { vlmApiKey: secrets.vlmApiKey }
                  : {}),
            },
          }
        : {}),
    };
  }
  async function run(name: string, action: (signal: AbortSignal) => Promise<void>) {
    const owner = lifetime.current?.signal;
    const previous = activeOperation.current;
    const interruptsStart = name === 'stop' && previous?.name === 'start';
    if (!owner || owner.aborted || (inFlight.current && !interruptsStart) || !baseline) return;
    // Aborting the HTTP wait does not stop the accepted service start; the stop API does.
    if (interruptsStart) previous.controller.abort();
    runtimePoll.current?.abort();
    const controller = new AbortController();
    const entry = { name, controller };
    activeOperation.current = entry;
    const abort = () => controller.abort();
    owner.addEventListener('abort', abort, { once: true });
    inFlight.current = true;
    setOperation(name);
    setNotice(null);
    setError('');
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause, t));
    } finally {
      owner.removeEventListener('abort', abort);
      if (!owner.aborted && activeOperation.current === entry) {
        activeOperation.current = undefined;
        inFlight.current = false;
        setOperation('');
      }
    }
  }
  function checkSaved() {
    if (!api.doctor || !baseline?.configured || busy) return;
    const check = api.doctor;
    void run('doctor', async (signal) => {
      setDoctor(undefined);
      const current = await api.settings(signal);
      if (signal.aborted) return;
      if (!current.configured || current.revision !== baseline.revision) {
        setStale(true);
        setError(t('checkStale'));
        return;
      }
      const result = await check(current.settings, signal);
      if (signal.aborted) return;
      const after = await api.settings(signal);
      if (signal.aborted) return;
      if (!after.configured || after.revision !== current.revision) {
        setStale(true);
        setError(t('checkStale'));
        return;
      }
      setDoctor(result);
    });
  }
  async function save(signal: AbortSignal) {
    if (!baseline || !dirty || stale) return;
    let result: Snapshot;
    try {
      result = await api.save(value(), baseline.revision, signal);
    } catch (cause) {
      signal.throwIfAborted();
      // A reported write conflict is authoritative even if the recovery read is lagging.
      if (isSettingsConflict(cause)) setStale(true);
      setSavedCheck(undefined);
      setDoctor(undefined);
      // A failed PATCH may already have committed. Never retry a write while recovering.
      try {
        const actual = await api.settings(signal, 'recovery');
        if (
          !signal.aborted &&
          cause instanceof AppError &&
          cause.code === ovErrors.configurationPartial
        ) {
          applySnapshot(actual);
        } else if (!signal.aborted && actual.revision !== baseline.revision) {
          // An uncertain write must not replace local edits or grant permission to retry blindly.
          setStale(true);
          setError(errorText(cause, t) + ' ' + t('checkStale'));
          return;
        }
      } catch (readError) {
        if (!signal.aborted) {
          setError([errorText(cause, t), errorText(readError, t)].join(' '));
        }
        return;
      }
      throw cause;
    }
    if (signal.aborted) return;
    applySnapshot(result);
    setNotice({ tone: 'success', text: t('settingsSaved') });
    await readRuntime(signal);
    if (signal.aborted) return;
    try {
      const status = await api.check(result.settings, signal);
      if (!signal.aborted) setSavedCheck(status);
    } catch (cause) {
      if (!signal.aborted) setError(t('settingsSaved') + ' · ' + errorText(cause, t));
    }
  }
  async function refresh(signal: AbortSignal) {
    setSavedCheck(undefined);
    let saved: Snapshot;
    try {
      saved = await api.settings(signal);
    } catch (cause) {
      signal.throwIfAborted();
      if (
        !(cause instanceof AppError) ||
        ![
          ovErrors.configAccessDenied,
          ovErrors.configWriteFailed,
          ovErrors.configurationPartial,
          ovErrors.generalModelUnavailable,
        ].some((code) => code === cause.code)
      )
        throw cause;
      saved = await api.settings(signal, 'recovery');
      if (!signal.aborted) setError(errorText(cause, t));
    }
    if (signal.aborted) return;
    applySnapshot(saved);
    setRuntime(undefined);
    setModels([]);
    const results = await Promise.allSettled([
      readRuntime(signal),
      readModels(signal),
      (async () => {
        if (!saved?.configured) return;
        const result = await api.check(saved.settings, signal);
        if (!signal.aborted) setSavedCheck(result);
      })(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }
  async function toggleRuntime(signal: AbortSignal) {
    if (dirty || !baseline?.configured || baseline.settings.management?.mode !== 'managed') return;
    const action =
      runtime?.running || runtime?.starting || operation === 'start' ? api.stop : api.start;
    if (!action) return;
    setSavedCheck(undefined);
    const result = await action(signal);
    if (signal.aborted) return;
    setRuntime(result);
    setRuntimeError('');
    if (result.running && !result.starting) {
      const result = await api.check(baseline.settings, signal);
      if (!signal.aborted) setSavedCheck(result);
    }
  }
  const studioUrl = draft.baseUrl.replace(/\/+$/, '') + '/studio/';
  const safeStudio = (() => {
    try {
      return ['http:', 'https:'].includes(new URL(studioUrl).protocol);
    } catch {
      return false;
    }
  })();
  const studioReady =
    !dirty &&
    baseline?.configured &&
    safeStudio &&
    savedCheck?.health &&
    savedCheck.ready &&
    savedCheck.initialized &&
    !savedCheck.error;
  const runtimeActive = !!(runtime?.running || runtime?.starting || operation === 'start');
  const serviceReady = !!(
    savedCheck?.health &&
    savedCheck.ready &&
    savedCheck.initialized &&
    !savedCheck.error
  );
  const { state, statusTone } = runtimePresentation(
    management.mode,
    serviceReady,
    operation,
    runtime,
    baseline?.configured ?? false,
    savedCheck,
  );
  const statusBadge = (
    <span className={css.ovBadge} data-tone={statusTone}>
      {t(state)}
    </span>
  );
  // A catalog entry becomes configuration only after an explicit selection.
  const currentVlm = management.vlm;
  const configuredGeneral = currentVlm?.source === 'general' && !!currentVlm.model;
  const currentModel = configuredGeneral
    ? models.find(
        (entry) => entry.model === currentVlm.model && entry.providerId === currentVlm.providerId,
      )
    : undefined;
  const currentModelLabel = configuredGeneral
    ? [currentVlm.model, currentModel?.providerName || currentVlm.providerId]
        .filter(Boolean)
        .join(' · ')
    : t('ovModelUnavailable');
  const modelMissing =
    configuredGeneral && !!currentVlm.providerId && !currentModel && !!api.models && !modelsError;

  function field(name: string, label: string, control: React.ReactNode, number = false) {
    return (
      <div className={css.field} key={name}>
        <div className={css.title}>
          <label htmlFor={id + name}>{label}</label>
        </div>
        <div className={css.control + ' ' + (number ? css.numberControl : css.ovControl)}>
          {control}
        </div>
      </div>
    );
  }
  function input(
    name: string,
    label: string,
    content: string | number,
    change: (value: string) => void,
    options: React.InputHTMLAttributes<HTMLInputElement> = {},
  ) {
    return field(
      name,
      t(label),
      <Input
        id={id + name}
        value={content}
        disabled={busy}
        maxLength={MAX_OV_FIELD_CHARS}
        {...options}
        onChange={(event) => change(event.target.value)}
      />,
      options.type === 'number',
    );
  }
  function display(name: string, label: string, content: string) {
    return field(
      name,
      t(label),
      <output id={id + name} className={css.ovValue}>
        {content || '—'}
      </output>,
    );
  }
  function secret(name: SecretField, label: string, stored: boolean) {
    function changed() {
      if (name !== 'apiKey' && !draft.management) setDraft({ ...draft, management });
      invalidate();
    }
    return field(
      name,
      t(label),
      <SecretFieldInput
        id={id + name}
        label={t(label)}
        t={t}
        value={secrets[name]}
        maxLength={MAX_OV_SECRET_BYTES}
        disabled={busy}
        stored={stored}
        clearing={!!clearing[name]}
        onChange={(value) => {
          changed();
          setSecrets({ ...secrets, [name]: value });
        }}
        onClear={(value) => {
          changed();
          setClearing({ ...clearing, [name]: value });
        }}
      />,
    );
  }
  function section(
    name: string,
    title: string,
    children: React.ReactNode,
    trailing?: React.ReactNode,
  ) {
    return (
      <section className={css.ovGroup} aria-labelledby={id + name}>
        <div className={css.ovHeader}>
          <h3 id={id + name}>{t(title)}</h3>
          {trailing}
        </div>
        {children}
      </section>
    );
  }
  const statusSummary = (
    <div className={css.ovBadges} role="status">
      {management.mode === 'managed' && runtime?.version && (
        <span className={css.ovBadge}>{t('ovVersion', { version: runtime.version })}</span>
      )}
      {statusBadge}
    </div>
  );
  return (
    <form
      className={css.panel}
      aria-label={t('ovSettings')}
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty && !stale) void run('save', save);
      }}
    >
      <SettingsTabs
        id={id}
        active="openViking"
        t={t}
        dirty={dirty}
        busy={busy}
        onChange={onChange}
        onClose={() => {
          if (dirty) setDiscard('close');
          else onClose();
        }}
      />
      <div
        className={css.body + ' ' + css.ovBody}
        role="tabpanel"
        id={id + '-body'}
        aria-labelledby={id + '-tab-openViking'}
      >
        {(error || stale) && (
          <SettingsFailure
            t={t}
            dirty={dirty}
            busy={busy}
            stale={stale}
            error={error || t('checkStale')}
            reload={() => setRevision((value) => value + 1)}
          />
        )}
        {!baseline && busy && <Skeleton layout="settings" label={t('loading')} />}
        {baseline && (
          <div className={css.ovSections}>
            {section(
              'service',
              'ovServiceTitle',
              <>
                <p className={css.ovHint}>{t('ovConnectionHint')}</p>
                {runtimeActive && <p className={css.ovHint}>{t('ovLockedMode')}</p>}
                {field(
                  'mode',
                  t('ovManagement'),
                  <Select
                    id={id + 'mode'}
                    label={t('ovManagement')}
                    value={management.mode}
                    placeholder={t('ovManagement')}
                    disabled={busy || runtimeActive}
                    t={t}
                    options={managementModes.map((value) => ({
                      value,
                      label: t(value === 'managed' ? 'ovManaged' : 'ovRemote'),
                    }))}
                    onChange={(mode) => {
                      if (isManagementMode(mode) && mode !== management.mode) {
                        setSecrets({ ...secrets, apiKey: '' });
                        setClearing({ ...clearing, apiKey: false });
                        updateManagement({ ...management, mode });
                      }
                    }}
                  />,
                )}
                {input(
                  'baseUrl',
                  'ovBaseUrl',
                  draft.baseUrl,
                  (baseUrl) => update({ ...draft, baseUrl }),
                  {
                    required: true,
                    type: 'url',
                    maxLength: MAX_OV_URL_BYTES,
                    readOnly: management.mode === 'managed',
                  },
                )}
                {input(
                  'account',
                  'ovStudioAccount',
                  draft.account,
                  (account) => update({ ...draft, account }),
                  { required: true, maxLength: MAX_OV_IDENTITY_BYTES },
                )}
                {input('user', 'ovStudioUser', draft.user, (user) => update({ ...draft, user }), {
                  required: true,
                  maxLength: MAX_OV_IDENTITY_BYTES,
                })}
                <p className={css.ovHint}>{t('ovStudioHint')}</p>
                {management.mode === 'managed' ? (
                  <>
                    {display('studioBaseUrl', 'ovStudioUrl', draft.baseUrl)}
                    {display(
                      'installationPath',
                      'ovInstallLocation',
                      runtime?.pythonPath || management.pythonPath,
                    )}
                    {input(
                      'port',
                      'ovPort',
                      management.port,
                      (port) => updateManagement({ ...management, port: Number(port) }),
                      { required: true, type: 'number', min: 1, max: MAX_OV_PORT, step: 1 },
                    )}
                  </>
                ) : (
                  <>
                    {secret('apiKey', 'ovConnectionKey', baseline.hasApiKey)}
                    <p className={css.ovHint}>{t('ovKeepSecret')}</p>
                  </>
                )}
                {management.mode === 'managed' && (runtimeError || runtime?.error) && (
                  <p role="alert" className={css.error}>
                    {runtimeError || t(runtime?.error ?? '')}
                  </p>
                )}
              </>,
              statusSummary,
            )}
            {section(
              'embedding',
              'ovEmbeddingTitle',
              <>
                {input(
                  'embeddingModel',
                  'ovEmbeddingModel',
                  management.embedding.model,
                  (model) =>
                    updateManagement({
                      ...management,
                      embedding: { ...management.embedding, model },
                    }),
                  { maxLength: MODEL_NAME_MAX_BYTES },
                )}
                {input(
                  'embeddingBase',
                  'ovEmbeddingBase',
                  management.embedding.apiBase,
                  (apiBase) =>
                    updateManagement({
                      ...management,
                      embedding: { ...management.embedding, apiBase },
                    }),
                  { type: 'url' },
                )}
                {input(
                  'dimension',
                  'ovDimension',
                  management.embedding.dimension ?? '',
                  (dimension) =>
                    updateManagement({
                      ...management,
                      embedding: {
                        ...management.embedding,
                        dimension: dimension === '' ? undefined : Number(dimension),
                      },
                    }),
                  { type: 'number', min: 1, max: MAX_EMBEDDING_DIMENSION, step: 1 },
                )}
                {secret('embeddingApiKey', 'ovEmbeddingKey', !!baseline.hasEmbeddingApiKey)}
                <p className={css.ovHint}>{t('ovKeepSecret')}</p>
              </>,
            )}
            {section(
              'vlm',
              'ovVlmTitle',
              <>
                {field(
                  'vlmSource',
                  t('ovVlmSource'),
                  <Select
                    id={id + 'vlmSource'}
                    label={t('ovVlmSource')}
                    value={vlmSelected ? management.vlm.source : ''}
                    placeholder=""
                    disabled={busy}
                    t={t}
                    options={modelSources.map((value) => ({
                      value,
                      label: t(value === 'general' ? 'ovVlmGeneral' : 'ovVlmCustom'),
                    }))}
                    onChange={(source) => {
                      if (!isModelSource(source)) return;
                      setVlmSelected(true);
                      setSecrets({ ...secrets, vlmApiKey: '' });
                      setClearing({ ...clearing, vlmApiKey: false });
                      updateManagement({
                        ...management,
                        vlm:
                          baseline.settings.management?.vlm.source === source
                            ? baseline.settings.management.vlm
                            : {
                                model: '',
                                apiBase: '',
                                source,
                              },
                      });
                    }}
                  />,
                )}
                {!vlmSelected ? null : management.vlm.source === 'general' ? (
                  <>
                    {management.mode === 'managed' && !configuredGeneral && models.length
                      ? field(
                          'currentGeneralModel',
                          t('ovCurrentGeneralModel'),
                          <Select
                            id={id + 'currentGeneralModel'}
                            label={t('ovCurrentGeneralModel')}
                            value=""
                            placeholder={t('ovModelUnavailable')}
                            t={t}
                            disabled={busy}
                            options={models.map((model, index) => ({
                              value: String(index),
                              label: [model.model, model.providerName || model.providerId].join(
                                ' · ',
                              ),
                            }))}
                            onChange={(index) => {
                              const selected = models[Number(index)];
                              if (selected)
                                updateManagement({
                                  ...management,
                                  vlm: {
                                    source: 'general',
                                    model: selected.model,
                                    providerId: selected.providerId,
                                    apiBase: '',
                                  },
                                });
                            }}
                          />,
                        )
                      : display('currentGeneralModel', 'ovCurrentGeneralModel', currentModelLabel)}
                    <p className={css.ovHint}>{t('ovGeneralHint')}</p>
                    {modelMissing && <p className={css.ovHint}>{t('ovModelMissing')}</p>}
                    <p className={css.ovHint}>
                      {t(
                        currentModel?.visionSupported === true
                          ? 'ovImageYes'
                          : currentModel?.visionSupported === false
                            ? 'ovTextOnly'
                            : 'ovImageUnknown',
                      )}
                    </p>
                    {modelsError && (
                      <p role="alert" className={css.error}>
                        {modelsError}
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    {input(
                      'vlmModel',
                      'ovVlmModel',
                      management.vlm.model,
                      (model) =>
                        updateManagement({ ...management, vlm: { ...management.vlm, model } }),
                      { maxLength: MODEL_NAME_MAX_BYTES },
                    )}
                    {input(
                      'vlmBase',
                      'ovVlmBase',
                      management.vlm.apiBase,
                      (apiBase) =>
                        updateManagement({ ...management, vlm: { ...management.vlm, apiBase } }),
                      { type: 'url' },
                    )}
                    {secret('vlmApiKey', 'ovVlmKey', !!baseline.hasVlmApiKey)}
                    <p className={css.ovHint}>{t('ovKeepSecret')}</p>
                  </>
                )}
              </>,
            )}
          </div>
        )}
      </div>
      <ActionBar
        placement="page"
        leading={
          <span className={css.ovFooterStatus} role="status">
            {busy ? t('ovBusy') : t(state)}
          </span>
        }
      >
        {baseline && (
          <>
            {management.mode === 'managed' && (
              <Button
                variant="outline"
                tone={runtimeActive ? 'warning' : 'neutral'}
                tooltip={dirty ? t('ovSavedOperationsHint') : undefined}
                disabled={
                  (busy && operation !== 'start') ||
                  dirty ||
                  !baseline.configured ||
                  !runtime ||
                  baseline.settings.management?.mode !== 'managed' ||
                  !(runtimeActive ? api.stop : api.start)
                }
                onClick={() => void run(runtimeActive ? 'stop' : 'start', toggleRuntime)}
              >
                {t(runtimeActive ? 'ovStop' : 'ovStart')}
              </Button>
            )}
            <Button
              disabled={busy || !studioReady}
              tooltip={t(studioReady ? 'ovOpenStudioHint' : 'ovStudioRequiresReady')}
              onClick={() => {
                if (studioReady) window.open(studioUrl, '_blank', 'noopener,noreferrer');
              }}
            >
              {t('ovOpenStudio')}
            </Button>
            <Button
              disabled={busy || stale || !api.doctor || !baseline?.configured}
              tooltip={t('savedConfigScope')}
              onClick={checkSaved}
            >
              {t('ovDoctor')}
            </Button>
          </>
        )}
        <Button
          disabled={busy}
          onClick={() => {
            if (dirty) setDiscard('refresh');
            else if (baseline) void run('refresh', refresh);
            else setRevision((n) => n + 1);
          }}
        >
          {t('ovRefresh')}
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={
            busy ||
            !baseline ||
            !dirty ||
            stale ||
            (vlmSelected && management.vlm.source === 'general' && !configuredGeneral)
          }
        >
          {t('ovSaveConfig')}
        </Button>
      </ActionBar>
      <Notification notice={notice} onDismiss={setNotice} duration={3000} />
      {doctor && (
        <DoctorResults
          doctor={doctor}
          t={t}
          scope={baseline?.settings.baseUrl ?? ''}
          busy={busy}
          close={() => setDoctor(undefined)}
          retry={checkSaved}
        />
      )}
      {discard && (
        <DiscardDialog
          t={t}
          title={t('discardSettings')}
          message={t(discard === 'refresh' ? 'ovRefreshDiscard' : 'discardSettingsHint')}
          onCancel={() => setDiscard(undefined)}
          onDiscard={() => {
            setDiscard(undefined);
            if (discard === 'refresh') {
              void run('refresh', refresh);
              return;
            }
            report(null);
            onClose();
          }}
        />
      )}
    </form>
  );
}
