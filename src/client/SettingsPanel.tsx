import { Skeleton } from './StateGuide';
import { displayPath } from './displayPath';
import { SettingsFailure } from './SettingsFailure';
import { PathChange } from './PathChange';
import { DirectoryChooser } from './DirectoryChooser';
import { workspaceErrors } from '../shared/errors/workspace';
import { AgentModelFields } from './AgentModelFields';
import { DelegationFields } from './DelegationFields';
import type { DelegationProvider } from '../shared/delegation';
import { sameAgentModel, type AgentModel } from '../shared/agentModels';
import { SettingsTabs, type SettingsTab } from './SettingsTabs';
import { useNavigationLock } from './NavigationLockContext';
import { FieldHelp } from './FieldHelp';
import { DiscardDialog, Modal } from './Modal';
import { TimeoutField } from './TimeoutField';
import * as React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import type { Api } from './api';
import { AppError, type Snapshot } from '../shared/workspace';
import { settingsBounds, parseSettings, sameSettings, type HostConfig } from '../shared/settings';
import type { Translate } from './locale';
import { Button, Input } from './Controls';
import { ActionBar } from './ActionBar';
import { Notification, type NotificationNotice } from './Notification';
import { errorText, isSettingsConflict } from './errors';
import css from './settings.module.css';

/** Workspace paths and Host deadlines retain their respective persistent owners. */
export function SettingsPanel({
  api,
  workspaceId,
  t,
  onSnapshot,
  workspaceTitle,
  workspacePath,
  onClose,
  onChange,
}: {
  api: Api;
  workspaceId: string;
  t: Translate;
  onSnapshot: (snapshot: Snapshot, resetSelection?: boolean) => void;
  workspaceTitle: string;
  workspacePath?: string;
  onClose: () => void;
  onChange: (tab: SettingsTab) => void;
}) {
  const reportLock = useNavigationLock();
  const id = useId();
  const [stale, setStale] = React.useState(false);
  const [baseline, setBaseline] = useState<{ path: string; config: HostConfig }>();
  const [model, setModel] = useState<AgentModel>();
  const [provider, setProvider] = useState<DelegationProvider>();
  const [username, setUsername] = useState('');
  const [path, setPath] = useState('');
  const [request, setRequest] = useState('');
  const [startup, setStartup] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<NotificationNotice | null>(null);
  const [revision, setRevision] = useState(0);
  const [confirmPath, setConfirmPath] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const dirty =
    !!baseline &&
    (!sameAgentModel(model, baseline.config.subagentModel) ||
      provider !== baseline.config.delegationProvider ||
      path !== baseline.path ||
      username !== (baseline.config.defaultUsername ?? '') ||
      request !== String(baseline.config.requestTimeoutMs) ||
      startup !== String(baseline.config.startupTimeoutMs));
  React.useLayoutEffect(() => {
    reportLock(
      dirty || busy
        ? {
            workspace: { id: workspaceId, title: workspaceTitle },
            feature: t('settings'),
            resource: { kind: 'settings' },
            state: busy ? (baseline ? 'saving' : 'loading') : 'dirty',
          }
        : null,
    );
  }, [dirty, busy, reportLock, workspaceId, workspaceTitle, t, !!baseline]);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setBusy(true);
    setError('');
    void Promise.all([api.settings(controller.signal), api.inspect(workspaceId, controller.signal)])
      .then(([config, snapshot]) => {
        if (controller.signal.aborted) return;
        onSnapshot(snapshot);
        setBaseline({ path: snapshot.projectPath, config });
        setStale(false);
        setPath(snapshot.projectPath);
        setModel(config.subagentModel);
        setProvider(config.delegationProvider);
        setUsername(config.defaultUsername ?? '');
        setRequest(String(config.requestTimeoutMs));
        setStartup(String(config.startupTimeoutMs));
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorText(cause, t));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [api, workspaceId, t, revision, onSnapshot]);
  async function save() {
    setConfirmPath(false);
    const signal = lifetime.current?.signal;
    if (!baseline || !signal || signal.aborted || busy || stale || !dirty) return;
    setError('');
    setNotice(null);
    setBusy(true);
    let configSaved = false;
    try {
      const candidate = parseSettings({
        prompts: baseline.config.prompts,
        promptExecutions: baseline.config.promptExecutions,
        defaultUsername: username,
        subagentModel: model,
        delegationProvider: provider,
        requestTimeoutMs: Number(request),
        startupTimeoutMs: Number(startup),
      });
      setUsername(candidate.defaultUsername ?? '');
      if (!path.trim()) throw new AppError(workspaceErrors.invalidPath);
      // The two stores cannot commit atomically. Advance each confirmed baseline
      // independently so a failed path write never replays a successful config edit.
      if (!sameSettings(candidate, baseline.config)) {
        const { prompts, promptExecutions } = await api.settings(signal);
        if (signal.aborted) return;
        const config = await api.saveSettings(
          { ...candidate, prompts, promptExecutions },
          prompts === baseline.config.prompts &&
            promptExecutions === baseline.config.promptExecutions
            ? baseline.config
            : { ...baseline.config, prompts, promptExecutions },
          signal,
        );
        if (signal.aborted) return;
        configSaved = true;
        setBaseline((previous) => previous && { ...previous, config });
        setModel(config.subagentModel);
        setProvider(config.delegationProvider);
        setUsername(config.defaultUsername ?? '');
        setRequest(String(config.requestTimeoutMs));
        setStartup(String(config.startupTimeoutMs));
      }
      if (path !== baseline.path) {
        const snapshot = await api.save(workspaceId, path, signal);
        if (signal.aborted) return;
        setBaseline((previous) => previous && { ...previous, path: snapshot.projectPath });
        setPath(snapshot.projectPath);
        onSnapshot(snapshot, true);
      }
      setNotice({ tone: 'success', text: t('settingsSaved') });
    } catch (cause) {
      if (!signal.aborted) {
        if (isSettingsConflict(cause)) setStale(true);
        const detail = errorText(cause, t);
        setError(configSaved ? t('settingsPartiallySaved', { error: detail }) : detail);
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className={css.panel}
      onSubmit={(event) => {
        event.preventDefault();
        if (stale) return;
        if (baseline && path !== baseline.path && path.trim()) setConfirmPath(true);
        else void save();
      }}
      aria-label={t('settings')}
      aria-busy={busy}
    >
      <SettingsTabs
        id={id}
        active="basic"
        t={t}
        dirty={dirty}
        busy={busy}
        onChange={onChange}
        onClose={() => {
          if (dirty) setConfirmClose(true);
          else onClose();
        }}
      />
      <div
        className={css.body}
        role="tabpanel"
        id={`${id}-body`}
        aria-labelledby={`${id}-tab-basic`}
      >
        {busy && !baseline && <Skeleton layout="settings" label={t('loading')} />}
        {(error || stale) && (
          <SettingsFailure
            stale={stale}
            t={t}
            dirty={dirty}
            busy={busy}
            error={error || t('checkStale')}
            reload={() => setRevision((value) => value + 1)}
          />
        )}
        {baseline && (
          <>
            <div className={css.scopeSummary}>
              <strong>{t('workspaceScopeLabel')}</strong>
              <span>{workspaceTitle}</span>
            </div>
            <div className={css.field}>
              <div className={css.title}>
                <label htmlFor={`${id}-path`}>{t('projectPath')}</label>
                <FieldHelp
                  label={t('settingHelp', { field: t('projectPath') })}
                  id={`${id}-path-hint`}
                  text={t('settingsPathHint')}
                />
              </div>
              <div className={`${css.control} ${css.pathControl}`}>
                <Input
                  id={`${id}-path`}
                  endAction={
                    <DirectoryChooser
                      root={workspacePath}
                      list={api.listDirectories}
                      t={t}
                      disabled={busy}
                      onChange={setPath}
                    />
                  }
                  value={path}
                  disabled={busy}
                  required
                  aria-describedby={`${id}-path-hint ${id}-preview`}
                  onChange={(event) => setPath(event.target.value)}
                />
              </div>
              <small id={id + '-preview'} className={css.previewPath}>
                {displayPath(workspacePath ?? '', path.trim())}
              </small>
            </div>
            <div className={css.scopeSummary}>
              <strong>{t('settingsGlobal')}</strong>
              <span>{t('globalScopeLabel')}</span>
            </div>
            <div className={css.field}>
              <div className={css.title}>
                <label htmlFor={`${id}-user`}>{t('defaultUsername')}</label>
                <FieldHelp
                  label={t('settingHelp', { field: t('defaultUsername') })}
                  id={`${id}-user-hint`}
                  text={t('usernameHint')}
                />
              </div>
              <div className={`${css.control} ${css.pathControl}`}>
                <Input
                  id={`${id}-user`}
                  placeholder={t('autoUser')}
                  value={username}
                  disabled={busy}
                  autoComplete="off"
                  aria-describedby={`${id}-user-hint`}
                  onChange={(event) => setUsername(event.target.value)}
                />
              </div>
            </div>
            <AgentModelFields
              key={revision}
              workspaceId={workspaceId}
              api={api}
              t={t}
              value={model}
              onChange={setModel}
              busy={busy}
            />
            <DelegationFields
              key={'delegation-' + revision}
              workspaceId={workspaceId}
              api={api}
              t={t}
              value={provider}
              onChange={setProvider}
              busy={busy}
            />
            <TimeoutField
              id={id + '-request'}
              t={t}
              label={t('requestTimeout')}
              help={t('requestTimeoutHint')}
              bounds={settingsBounds.requestTimeoutMs}
              value={request}
              onChange={setRequest}
              disabled={busy}
            />
            <TimeoutField
              id={id + '-startup'}
              t={t}
              label={t('startupTimeout')}
              help={t('startupTimeoutHint')}
              bounds={settingsBounds.startupTimeoutMs}
              value={startup}
              onChange={setStartup}
              disabled={busy}
            />
          </>
        )}
      </div>
      <ActionBar placement="page">
        {(dirty || !baseline || error) && (
          <Button
            disabled={busy}
            onClick={() => {
              setNotice(null);
              setRevision((value) => value + 1);
            }}
          >
            {t(baseline ? 'cancel' : 'refresh')}
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={busy || stale || !dirty}>
          {t(busy && baseline ? 'savingDocument' : 'save')}
        </Button>
      </ActionBar>
      {confirmPath && baseline && (
        <PathChange
          title={workspaceTitle}
          t={t}
          from={baseline.path}
          to={path}
          cancel={() => setConfirmPath(false)}
          apply={() => void save()}
        />
      )}
      <Notification duration={3000} notice={notice} onDismiss={setNotice} />
      {confirmClose && (
        <DiscardDialog
          t={t}
          title={t('discardSettings')}
          message={t('discardSettingsHint')}
          onCancel={() => setConfirmClose(false)}
          onDiscard={() => {
            reportLock(null);
            onClose();
          }}
        />
      )}
    </form>
  );
}
