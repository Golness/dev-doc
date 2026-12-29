import { Skeleton } from './StateGuide';
import { SettingsFailure } from './SettingsFailure';
import * as React from 'react';
import { request } from './api';
import {
  MAX_YUNXIAO_TOKEN_CHARS,
  MAX_YUNXIAO_ID_CHARS,
  parseYunxiaoStatus,
} from '../shared/yunxiao';
import type { Workspace } from '../shared/workspace';
import { SettingsTabs, type SettingsTab } from './SettingsTabs';
import { useNavigationLock } from './NavigationLockContext';
import { Button, Input } from './Controls';
import { ActionBar } from './ActionBar';
import { errorText, isSettingsConflict } from './errors';
import type { Translate } from './locale';
import css from './settings.module.css';

export function YunxiaoSettings({
  workspace,
  t,
  onChange,
  onClose,
}: {
  workspace: Workspace;
  t: Translate;
  onChange: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const id = React.useId();
  const lock = useNavigationLock();
  const [stale, setStale] = React.useState(false);
  const [baseline, setBaseline] = React.useState<ReturnType<typeof parseYunxiaoStatus>>();
  const [project, setProject] = React.useState('');
  const [org, setOrg] = React.useState('');
  const [token, setToken] = React.useState('');
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState('');
  const [saved, setSaved] = React.useState(false);
  const [clearing, setClearing] = React.useState(false);
  const [visible, setVisible] = React.useState(false);
  const [tested, setTested] = React.useState(false);
  const [revision, reload] = React.useReducer((v: number) => v + 1, 0);
  function resetResult() {
    setSaved(false);
    setTested(false);
    setError('');
  }
  React.useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);
  const lifetime = React.useRef<AbortController | null>(null);
  const dirty =
    !!baseline && (clearing || !!token || org !== baseline.org || project !== baseline.project);
  React.useLayoutEffect(
    () =>
      lock(
        dirty || busy
          ? {
              workspace: { id: workspace.id, title: workspace.title },
              feature: t('settings'),
              resource: { kind: 'settings' },
              state: busy ? (baseline ? 'saving' : 'loading') : 'dirty',
            }
          : null,
      ),
    [lock, dirty, busy, baseline, t, workspace],
  );
  React.useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void request({ operation: 'readYunxiao' }, controller.signal)
      .then(parseYunxiaoStatus)
      .then((data) => {
        if (!controller.signal.aborted) {
          setBaseline(data);
          setStale(false);
          setOrg(data.org);
          setProject(data.project);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorText(cause, t));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [t, revision]);
  const needsToken = !baseline?.configured && !token.trim();
  async function save(test = false) {
    const signal = lifetime.current?.signal;
    if (
      needsToken ||
      !signal ||
      busy ||
      stale ||
      (!test && !dirty) ||
      !baseline ||
      (clearing && test)
    )
      return;
    resetResult();
    setBusy(true);
    setError('');
    try {
      const data = parseYunxiaoStatus(
        await request(
          clearing
            ? { operation: 'clearYunxiao', expectedRevision: baseline.revision }
            : {
                operation: test ? 'testYunxiao' : 'saveYunxiao',
                expectedRevision: baseline.revision,
                org: org.trim(),
                project: project.trim(),
                token: token.trim(),
              },
          signal,
        ),
      );
      if (!signal.aborted) {
        if (test) {
          setTested(true);
          return;
        }
        setClearing(false);
        setVisible(false);
        setBaseline(data);
        setOrg(data.org);
        setProject(data.project);
        setToken('');
        setSaved(true);
      }
    } catch (cause) {
      if (!signal.aborted) {
        if (isSettingsConflict(cause)) setStale(true);
        setError(errorText(cause, t));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className={css.panel}
      aria-label={t('settings')}
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <SettingsTabs
        id={id}
        active="yunxiao"
        onChange={onChange}
        dirty={dirty}
        busy={busy}
        onClose={onClose}
        t={t}
      />
      <div
        className={css.body}
        role="tabpanel"
        id={id + '-body'}
        aria-labelledby={id + '-tab-yunxiao'}
      >
        {(error || stale) && (
          <SettingsFailure
            stale={stale}
            t={t}
            dirty={dirty}
            busy={busy}
            error={error || t('checkStale')}
            reload={() => {
              setToken('');
              setClearing(false);
              setVisible(false);
              resetResult();
              setBusy(true);
              reload();
            }}
          />
        )}
        {baseline ? (
          <>
            <div className={css.field}>
              <label className={css.title} htmlFor={id + '-token'}>
                {t('yxToken')}
              </label>
              <div className={[css.control, css.pathControl].join(' ')}>
                <Input
                  type={visible && token ? 'text' : 'password'}
                  autoComplete="new-password"
                  maxLength={MAX_YUNXIAO_TOKEN_CHARS}
                  required={!baseline.configured}
                  placeholder={baseline.configured ? t('yxKeep') : t('yxToken')}
                  id={id + '-token'}
                  value={token}
                  disabled={busy || clearing}
                  onChange={(e) => {
                    resetResult();
                    setToken(e.target.value);
                    if (!e.target.value) setVisible(false);
                  }}
                />
                {token && (
                  <Button size="sm" disabled={busy} onClick={() => setVisible((v) => !v)}>
                    {t(visible ? 'yxHide' : 'yxShow')}
                  </Button>
                )}
                {baseline.configured && (
                  <Button
                    size="sm"
                    tone={clearing ? 'neutral' : 'danger'}
                    tooltip={dirty && !clearing ? t('yxEditFirst') : undefined}
                    disabled={busy || (dirty && !clearing)}
                    onClick={() => {
                      setClearing(!clearing);
                      resetResult();
                    }}
                  >
                    {t(clearing ? 'yxClearUndo' : 'yxClear')}
                  </Button>
                )}
              </div>
            </div>
            <div className={css.field}>
              <label className={css.title} htmlFor={id + '-org'}>
                {t('yxOrg')}
              </label>
              <div className={[css.control, css.pathControl].join(' ')}>
                <Input
                  id={id + '-org'}
                  maxLength={MAX_YUNXIAO_ID_CHARS}
                  value={org}
                  disabled={busy || clearing}
                  onChange={(e) => {
                    resetResult();
                    setOrg(e.target.value);
                  }}
                />
              </div>
            </div>
            <div className={css.field}>
              <label className={css.title} htmlFor={id + '-project'}>
                {t('yxProject')}
              </label>
              <div className={[css.control, css.pathControl].join(' ')}>
                <Input
                  id={id + '-project'}
                  maxLength={MAX_YUNXIAO_ID_CHARS}
                  value={project}
                  disabled={busy || clearing}
                  onChange={(e) => {
                    resetResult();
                    setProject(e.target.value);
                  }}
                />
              </div>
            </div>
            <p>{t('yxHelp')}</p>
            {clearing && <p role="status">{t('yxMarked')}</p>}
            {tested && <p role="status">{t('yxTested')}</p>}
            {saved && <p role="status">{t('yxSaved')}</p>}
          </>
        ) : (
          busy && <Skeleton layout="settings" label={t('loading')} />
        )}
      </div>
      <ActionBar placement="page">
        <Button
          disabled={
            busy || stale || clearing || !baseline || (!baseline.configured && !token.trim())
          }
          onClick={() => void save(true)}
        >
          {t('yxTest')}
        </Button>
        {(dirty || error) && (
          <Button
            disabled={busy}
            onClick={() => {
              setOrg(baseline?.org ?? '');
              setProject(baseline?.project ?? '');
              setToken('');
              setVisible(false);
              setClearing(false);
              resetResult();
              setBusy(true);
              reload();
            }}
          >
            {t(dirty ? 'cancel' : 'refresh')}
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={!dirty || busy || stale || needsToken}>
          {t('save')}
        </Button>
      </ActionBar>
    </form>
  );
}
