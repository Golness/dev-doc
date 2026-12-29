import * as React from 'react';
import { Skeleton } from './StateGuide';
import { parseTraceCase, type TraceCase } from '../shared/trace';
import { type Api, request } from './api';
import { Button } from './Controls';
import { CopyButton } from './CopyButton';
import { errorText } from './errors';
import type { Translate } from './locale';
import css from './ui.module.css';

export function TraceContinuation({
  api,
  workspaceId,
  projectPath,
  directory,
  t,
  onOpen,
}: {
  api: Api;
  workspaceId: string;
  projectPath: string;
  directory: string;
  t: Translate;
  onOpen: (path: string) => void | Promise<void>;
}) {
  const [state, setState] = React.useState<TraceCase>();
  const [error, fail] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [revision, reload] = React.useReducer((v: number) => v + 1, 0);
  const pending = React.useRef<AbortController | null>(null);
  const send = api.request ?? request;
  const target = React.useMemo(
    () => ({
      operation: 'traceCase' as const,
      workspaceId,
      expectedProjectPath: projectPath,
      directory,
    }),
    [workspaceId, projectPath, directory],
  );
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fail('');
    setBusy(false);
    setState(undefined);
    void send({ ...target, action: 'inspect' }, signal)
      .then((raw) => {
        if (!signal.aborted) setState(parseTraceCase(raw, directory));
      })
      .catch((cause: unknown) => {
        if (!signal.aborted) fail(errorText(cause, t));
      });
    return () => {
      controller.abort();
      pending.current?.abort();
      pending.current = null;
    };
  }, [send, target, t, directory, revision]);
  async function proceed() {
    if (!state || pending.current) return;
    const owner = new AbortController();
    pending.current = owner;
    const { signal } = owner;
    setBusy(true);
    fail('');
    try {
      const result = state.path
        ? state
        : parseTraceCase(await send({ ...target, action: 'promote' }, signal), directory);
      if (signal.aborted) return;
      setState(result);
      if (result.path) await onOpen(result.path);
    } catch (cause) {
      if (!signal.aborted) fail(errorText(cause, t));
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <section aria-label={t('traceReport')} className={css.createPreview} aria-busy={busy}>
      {error ? (
        <div role="alert">
          {error}{' '}
          <Button size="sm" onClick={reload}>
            {t('traceRead')}
          </Button>
        </div>
      ) : !state ? (
        <Skeleton layout="summary" label={t('loading')} />
      ) : state.eligible || state.path ? (
        <>
          <div className={css.branchInfo}>
            <strong>{state.environment.toUpperCase()}</strong>
            <code>
              {state.branch} · {state.head.slice(0, 10)}
            </code>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void proceed()}>
              {t(state.path ? 'traceOpen' : 'tracePromote')}
            </Button>
          </div>
          <div className={css.branchInfo}>
            {t('newBranch')} <code>{state.destination}</code>
            <CopyButton compact value={state.destination} label={t('copyBranch')} t={t} />
          </div>
          {state.eligible && <span className={css.creationHint}>{t('traceResumeHint')}</span>}
        </>
      ) : (
        <span role="status">{t('traceNoRepair')}</span>
      )}
    </section>
  );
}
