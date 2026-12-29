import { DefaultsContext } from './DefaultsContext';
import * as React from 'react';
import { OpenVikingContext } from './OpenVikingContext';
import type { ImportRecord, ImportSelection, ObservedRemoteFile } from '../shared/openviking';
import { Modal } from './Modal';
import { Button } from './Controls';
import { FieldHelp } from './FieldHelp';
import { Notification, type NotificationNotice } from './Notification';
import { errorText } from './errors';
import type { Translate } from './locale';
import css from './files.module.css';
const active = (record: ImportRecord | null) =>
  record?.state === 'queued' || record?.state === 'running';

/** Polling belongs to this mounted action. The Worker owns the accepted import independently. */
export function OpenVikingImportAction({
  selection,
  saved,
  title,
  close,
  onConfigure,
  t,
}: {
  selection: ImportSelection;
  saved: string;
  title: string;
  close: () => void;
  onConfigure?: () => void;
  t: Translate;
}) {
  const { importMs, importRetryMs, importFailures } = React.useContext(DefaultsContext).polling;
  const api = React.useContext(OpenVikingContext);
  const id = React.useId();
  const [configured, setConfigured] = React.useState<boolean>();
  const [record, setRecord] = React.useState<ImportRecord | null>(null);
  const [remote, setRemote] = React.useState<ObservedRemoteFile | null>(null);
  const [confirmRemove, setConfirmRemove] = React.useState<typeof remote>(null);
  const [removing, setRemoving] = React.useState(false);
  const [removeError, setRemoveError] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [starting, setStarting] = React.useState(false);
  const [error, setError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const lifetime = React.useRef<AbortController>(undefined);
  const pending = React.useRef(false);
  const { workspaceId, directory, path, expectedProjectPath } = selection;
  const source = React.useMemo(
    () => ({ workspaceId, directory, path, expectedProjectPath }),
    [workspaceId, directory, path, expectedProjectPath],
  );
  React.useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    pending.current = false;
    setStarting(false);
    setRemoving(false);
    setConfirmRemove(null);
    void api
      .settings(controller.signal, 'connection')
      .then((value) => {
        if (!controller.signal.aborted) setConfigured(value.configured);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setConfigured(false);
          setError(errorText(cause, t));
        }
      });
    return () => controller.abort();
  }, [api, t, source]);
  React.useEffect(() => {
    if (!configured) {
      setLoading(configured === undefined);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    setLoading(true);
    setError('');
    setRecord(null);
    setRemote(null);
    async function poll() {
      try {
        const value = await api.status(source, controller.signal);
        if (controller.signal.aborted) return;
        failures = 0;
        setError('');
        setRecord(value.record);
        setRemote(value.remote);
        setLoading(false);
        if (active(value.record)) {
          timer = setTimeout(() => void poll(), importMs);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setLoading(false);
          setError(errorText(cause, t));
          if (++failures < importFailures) timer = setTimeout(() => void poll(), importRetryMs);
        }
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, configured, source, saved, revision, t, importMs, importRetryMs, importFailures]);
  async function start() {
    if (pending.current || loading) return;
    if (!configured) {
      onConfigure?.();
      return;
    }
    if (active(record)) {
      setRevision((n) => n + 1);
      return;
    }
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    pending.current = true;
    setStarting(true);
    setError('');
    setNotice(null);
    try {
      const value = await api.import(source, saved, signal);
      if (signal.aborted) return;
      setRecord(value.record);
      if (value.skipped) setNotice({ tone: 'info', text: t('ovUnchanged') });
      setRevision((n) => n + 1);
    } catch (cause) {
      if (!signal.aborted) setError(errorText(cause, t));
    } finally {
      if (lifetime.current?.signal === signal) pending.current = false;
      if (!signal.aborted) setStarting(false);
    }
  }
  async function remove() {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || pending.current || !confirmRemove || active(record)) return;
    pending.current = true;
    setRemoving(true);
    setRemoveError('');
    setNotice(null);
    try {
      const value = await api.remove(source, confirmRemove, signal);
      if (signal.aborted) return;
      setRecord(value.record);
      setRemote(null);
      setConfirmRemove(null);
      setNotice({ tone: 'success', text: t('ovRemoved') });
      setRevision((n) => n + 1);
    } catch (cause) {
      if (!signal.aborted) setRemoveError(errorText(cause, t));
    } finally {
      if (lifetime.current?.signal === signal) pending.current = false;
      if (!signal.aborted) setRemoving(false);
    }
  }
  function actionLabel() {
    if (!configured && onConfigure && !loading) return 'ovConfigure';
    if (starting) return 'ovStarting';
    if (active(record)) return 'ovRefreshStatus';
    if (record?.state === 'succeeded') return 'ovReimport';
    if (record?.state === 'failed' || record?.state === 'interrupted') return 'ovRetry';
    return 'ovImport';
  }
  const pathLabel = [expectedProjectPath, directory, path].join('/');
  if (confirmRemove)
    return (
      <Modal
        step="remove"
        size="compact"
        showCancel
        title={t('ovRemoveTitle')}
        busy={removing}
        onClose={() => setConfirmRemove(null)}
        t={t}
        footer={
          <Button tone="danger" disabled={removing} onClick={() => void remove()}>
            {t(removing ? 'ovRemoving' : 'ovRemove')}
          </Button>
        }
      >
        <p>{t('ovRemoveConfirm', { path })}</p>
        <div className={css.importDetails}>
          <p>{confirmRemove.uri}</p>
        </div>
        {removeError && <p role="alert">{removeError}</p>}
      </Modal>
    );
  const status = !configured
    ? 'ovConfigureFirst'
    : record
      ? 'ovState_' + record.state
      : 'ovNotImported';
  return (
    <Modal step="index" title={title} t={t} onClose={close} busy={starting}>
      <p>{pathLabel}</p>
      <p role={error || record?.error ? 'alert' : 'status'}>
        {error || (record?.error ? t(record.error) : t(loading ? 'loading' : status))}
      </p>
      <Button
        data-initial-focus
        size="sm"
        disabled={loading || starting || (!configured && !onConfigure)}
        onClick={() => void start()}
      >
        {t(actionLabel())}
      </Button>
      {(remote || record) && (
        <FieldHelp
          id={id + '-status'}
          label={t('ovImportDetails')}
          text={
            <div className={css.importDetails}>
              <dl>
                {remote && (
                  <>
                    <dt>{t('ovRemoteFile')}</dt>
                    <dd>{t(remote.exists ? 'ovRemotePresent' : 'ovRemoteAbsent')}</dd>
                  </>
                )}
                {record && (
                  <>
                    <dt>{t('ovPhase')}</dt>
                    <dd>{t('ovPhase_' + record.phase)}</dd>
                    <dt>{t('ovOriginal')}</dt>
                    <dd>{record.originalUri}</dd>
                    <dt>{t('ovIndexed')}</dt>
                    <dd>{record.indexedUri}</dd>
                  </>
                )}
              </dl>
            </div>
          }
        />
      )}
      {remote?.exists && (
        <Button
          variant="outline"
          tone="danger"
          size="sm"
          disabled={loading || starting || active(record)}
          onClick={() => {
            setRemoveError('');
            setConfirmRemove(remote);
          }}
        >
          {t(removing ? 'ovRemoving' : 'ovRemove')}
        </Button>
      )}
      <Notification notice={notice} onDismiss={setNotice} />
    </Modal>
  );
}
