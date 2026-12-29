import { Skeleton } from './StateGuide';
import { closure, suggested } from './batch';
import { DeliveryContext } from './deliveryContext';
import * as React from 'react';
import { Button, Checkbox, DisclosureSummary, TextArea } from './Controls';
import { CodeReview } from './CodeReview';
import { StageSurface } from './StageSurface';

import { TextDiff } from './TextDiff';
import { compareText } from './textReview';
import { taskNo } from './TaskReview';
import { SolutionContext, codingStatus } from './solutionTasks';
import {
  parseCodingState,
  parsePreview,
  FILE_LIMIT,
  type CodingState,
  type CodingPreview,
  type CodingSelection,
} from '../shared/coding';
import type { SolutionTarget } from '../shared/solution';
import type { TaskPlan } from '../shared/taskPlan';
import { parseJob } from '../shared/agentJobs';
import type { Translate } from './locale';
import type { request } from './api';
import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';
import { errorText } from './errors';
import css from './coding.module.css';

type Props = {
  target: SolutionTarget;
  workspace: string;
  send: typeof request;
  plan: TaskPlan;
  revision: number;
  blocked: string;
  onBack: () => void;
  t: Translate;
};
type Page = 'select' | 'confirm' | 'progress';
function Elapsed({ start, t }: { start: number; t: Translate }) {
  const [now, set] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = setInterval(() => set(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span>
      {t('codingTime')} {Math.max(0, Math.floor((now - start) / 1000))} {t('codingUnit')}
    </span>
  );
}

export function CodingAction({
  target,
  workspace,
  send,
  plan,
  revision,
  blocked,
  t,
  onBack,
}: Props) {
  const scope = React.useContext(SolutionContext),
    track = scope?.track;
  const delivery = React.useContext(DeliveryContext);
  const [batch] = React.useState(() =>
    delivery?.batch?.revision === revision ? delivery.batch : undefined,
  );
  const [review, showReview] = React.useState(!batch);
  const draftKey = JSON.stringify([workspace, target, revision, plan.version]);
  const draft = scope?.selections.get(draftKey);
  const [state, setState] = React.useState<CodingState | null>();
  const [page, open] = React.useState<Page>();
  const [selected, select] = React.useState<string[]>(
    batch?.ids ?? draft?.ids ?? plan.tasks.map((x) => x.id),
  );
  const [manual, edit] = React.useState<string | undefined>(batch ? undefined : draft?.files);
  React.useEffect(() => {
    if (!scope || (page !== 'select' && page !== 'confirm')) return;
    if (selected.length || manual !== undefined)
      scope.selections.set(draftKey, { ids: selected, files: manual });
    else scope.selections.delete(draftKey);
  }, [scope?.selections, draftKey, selected, manual, page]);
  const [preview, approve] = React.useState<CodingPreview>();
  const [resume, from] = React.useState<string | null>(null);
  const [grant, allow] = React.useState(false),
    [checks, verify] = React.useState(false);
  const [error, fail] = React.useState(''),
    [busy, setBusy] = React.useState(false);
  const [failed, offline] = React.useState(false);
  const [file, show] = React.useState<CodingState['data']['files'][number]>();
  const [refresh, reload] = React.useReducer((n: number) => n + 1, 0);
  const action = React.useRef<AbortController>(undefined);
  const { workspaceId, directory, path, expectedProjectPath } = target;
  const common = React.useMemo(
    () => ({ operation: 'coding' as const, workspaceId, directory, path, expectedProjectPath }),
    [workspaceId, directory, path, expectedProjectPath],
  );
  const item = state && scope?.items.get(state.job.id);
  const job = item && item.job.revision >= state.job.revision ? item.job : state?.job;
  const active = !!job && !job.terminal;
  const finished = state?.data.steps.length ?? 0;
  const live = job?.revision;
  React.useEffect(() => () => action.current?.abort(), []);
  React.useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    void send({ ...common, action: 'inspect' }, signal)
      .then((value) => {
        if (signal.aborted) return;
        const next = parseCodingState(value);
        offline(false);
        open((current) =>
          next === null || (batch && !current) ? 'select' : (current ?? 'progress'),
        );
        setState(next);
        if (next && !next.job.terminal)
          track?.({
            job: next.job,
            target: common,
            workspace,
            coding: true,
            offset: next.data.order.length - next.job.total,
          });
      })
      .catch((e) => {
        if (!signal.aborted) {
          open('progress');
          offline(true);
          fail(errorText(e, t));
        }
      });
    return () => controller.abort();
  }, [common, workspace, send, t, track, refresh]);
  React.useEffect(() => {
    if (
      job &&
      state &&
      live !== state.job.revision &&
      (job.terminal || job.accepted > state.job.accepted)
    )
      reload();
  }, [live, job?.terminal, job?.accepted, state?.job.revision]);
  const included = closure(plan, selected);
  const contents = manual ?? suggested(plan, included);
  const paths = contents
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const choose = (ids: string[]) => {
    select(ids);
    from(null);
    approve(undefined);
  };
  const startOver = () => {
    fail('');
    edit(undefined);
    choose(plan.tasks.map((x) => x.id));
    open('select');
  };
  async function submit(input: CodingSelection, confirmed?: CodingPreview) {
    if (action.current || blocked || active) return;
    const controller = new AbortController(),
      { signal } = controller;
    action.current = controller;
    setBusy(true);
    fail('');
    try {
      if (confirmed) {
        if (!grant || !checks) return;
        const next = parseJob(
          await send(
            {
              ...common,
              ...input,
              action: 'start',
              ticket: confirmed.ticket,
              approved: true,
              checks: true,
              key: crypto.randomUUID(),
            },
            signal,
          ),
        );
        if (signal.aborted) return;
        if (job) scope?.forget(job.id);
        track?.({
          job: next,
          target: common,
          workspace,
          coding: true,
          offset: confirmed.completed,
        });
        scope?.selections.delete(draftKey);
        delivery?.select(undefined);
        delivery?.reload();
        showReview(false);
        open('progress');
        setState(undefined);
        reload();
      } else {
        const next = parsePreview(await send({ ...common, ...input, action: 'preview' }, signal));
        if (signal.aborted) return;
        approve(next);
        allow(false);
        verify(false);
        open('confirm');
      }
    } catch (e) {
      if (!signal.aborted) {
        fail(
          e instanceof AppError &&
            [String(workspaceErrors.invalidPath), String(workspaceErrors.fileChanged)].includes(
              e.code,
            )
            ? t('codingFailedScope')
            : errorText(e, t),
        );
        if (confirmed) {
          open('select');
          reload();
        }
      }
    } finally {
      action.current = undefined;
      if (!signal.aborted) setBusy(false);
    }
  }
  const input = { selected, version: plan.version, revision, paths, resume };
  const previewPending = React.useRef(!!batch?.preview);
  React.useEffect(() => {
    if (!previewPending.current || page !== 'select' || state === undefined) return;
    previewPending.current = false;
    if (!active && !blocked && paths.length && paths.length <= FILE_LIMIT) void submit(input);
  }, [state, page]);
  const name = (id: string) => {
    const i = plan.tasks.findIndex((t) => t.id === id);
    return i < 0 ? id.slice(0, 12) : taskNo(i) + '　' + plan.tasks[i].title;
  };
  const data = state?.data;
  const stale = data && (data.spec.revision !== revision || data.spec.version !== plan.version);
  const close = () => {
    if (page === 'confirm') open('select');
    else if (page === 'select' && state) open('progress');
    else onBack();
    if (!failed) fail('');
  };
  const retry = () => {
    fail('');
    reload();
  };
  const footer = failed ? (
    <>
      <Button onClick={close}>{t('returnTasks')}</Button>
      <Button onClick={retry}>{t('refresh')}</Button>
    </>
  ) : page === 'progress' ? (
    <>
      <Button disabled={busy} onClick={close}>
        {t('returnTasks')}
      </Button>
      {active && item ? (
        <Button
          tone="warning"
          disabled={job?.status === 'cancelling'}
          onClick={() => scope?.stop(item)}
        >
          {t('codingStop')}
        </Button>
      ) : (
        data &&
        !active && (
          <>
            {state?.job.status === 'succeeded' && (
              <Button variant="primary" onClick={() => showReview(true)}>
                {t('promptReview')}
              </Button>
            )}
            <Button disabled={busy || !!blocked} onClick={startOver}>
              {t('codingAgain')}
            </Button>
            {!stale && !!finished && finished < data.order.length && job && (
              <Button
                variant="primary"
                disabled={busy || !!blocked}
                onClick={() => {
                  const next = {
                    ...input,
                    selected: data.spec.selected,
                    paths: Object.keys(data.spec.files),
                    resume: job.id,
                  };
                  select(next.selected);
                  edit(next.paths.join('\n'));
                  from(next.resume);
                  void submit(next);
                }}
              >
                {t('codingResume')}
              </Button>
            )}
          </>
        )
      )}
    </>
  ) : page === 'select' ? (
    <>
      <Button disabled={busy} onClick={close}>
        {t(state ? 'codingView' : 'returnTasks')}
      </Button>
      <Button
        variant="primary"
        disabled={
          !!blocked ||
          busy ||
          active ||
          !selected.length ||
          !paths.length ||
          paths.length > FILE_LIMIT
        }
        onClick={() => void submit(input)}
      >
        {t('codingPreview')}
      </Button>
    </>
  ) : (
    <>
      <Button disabled={busy} onClick={() => open('select')}>
        {t('back')}
      </Button>
      <Button
        variant="primary"
        disabled={!!blocked || busy || !grant || !checks}
        onClick={() => void submit(input, preview)}
      >
        {t('codingStart')}
      </Button>
    </>
  );
  if (!page) return <Skeleton layout="list" label={t('loading')} />;
  return (
    <>
      {review && state?.job.status === 'succeeded' ? (
        <CodeReview
          key={state.job.id}
          target={common}
          source={state}
          plan={plan}
          workspace={workspace}
          send={send}
          t={t}
          blocked={!!blocked || !!stale}
          onClose={() => showReview(false)}
        />
      ) : file ? (
        <TextDiff
          comparison={compareText(file.before ?? '', file.after)}
          t={t}
          fileName={file.path}
          beforeLabel={
            file.before === null
              ? t('codingNewFile')
              : stale
                ? t('codingOriginal')
                : plan.head.slice(0, 12)
          }
          afterLabel={t('codingChanges')}
          onBack={() => show(undefined)}
        />
      ) : (
        page && (
          <StageSurface
            confirm={page === 'confirm'}
            title={t(
              page === 'select'
                ? 'codingPick'
                : page === 'confirm'
                  ? 'codingPreview'
                  : 'promptCoding',
            )}
            t={t}
            size="wide"
            busy={busy}
            onClose={close}
            showCancel={page !== 'progress'}
            footer={footer}
          >
            <div className={css.content}>
              <strong>
                {directory} · {t('codingVersion')} v
                {page === 'progress' && data ? data.spec.revision : revision}
              </strong>
              <small>
                {workspace} / {expectedProjectPath}
                {!(page === 'progress' && stale) && (
                  <>
                    {' '}
                    · {plan.branch} · {plan.head.slice(0, 12)}
                  </>
                )}
              </small>
              {blocked && <p role="alert">{blocked}</p>}
              {page === 'select' && (
                <>
                  {active && <p role="status">{t('batchWriter')}</p>}
                  {paths.length > FILE_LIMIT && <p role="alert">{t('batchLimit')}</p>}
                  <div className={css.list}>
                    {plan.tasks.map((task, i) => {
                      const automatic = included.has(task.id) && !selected.includes(task.id);
                      return (
                        <label key={task.id}>
                          <Checkbox
                            disabled={busy || automatic}
                            checked={included.has(task.id)}
                            onChange={(e) =>
                              choose(
                                e.target.checked
                                  ? [...selected, task.id]
                                  : selected.filter((id) => id !== task.id),
                              )
                            }
                          />
                          <span>
                            {taskNo(i)}　{task.title}
                            {automatic && <small> · {t('codingAuto')}</small>}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <small>
                    {t('codingRead')} · {t('projectSources')}
                  </small>
                  <strong>
                    {t('codingPaths')} · {paths.length}/{FILE_LIMIT}
                  </strong>
                  <small>{t('codingHelp')}</small>
                  <TextArea
                    rows={5}
                    spellCheck={false}
                    disabled={busy}
                    aria-label={t('codingPaths')}
                    value={contents}
                    onChange={(e) => {
                      edit(e.target.value);
                      from(null);
                    }}
                  />
                </>
              )}
              {page === 'confirm' && preview && (
                <>
                  <strong>
                    {t('codingOrder')} · {t('codingCount')} {preview.order.length} /{' '}
                    {plan.tasks.length}
                  </strong>
                  <ol>
                    {preview.order.map((id, i) => (
                      <li key={id}>
                        {name(id)} {i < preview.completed && t('codingDone')}
                        <div>
                          <small>
                            {t('planAcceptance')} ·{' '}
                            {plan.tasks.find((task) => task.id === id)?.acceptance}
                          </small>
                        </div>
                      </li>
                    ))}
                  </ol>
                  <div>
                    {t('solutionBackend')} · {preview.backend}
                  </div>
                  {preview.skill && (
                    <div>
                      {t('promptSkill')} · {preview.skill}
                    </div>
                  )}
                  <div>
                    {t('codingRead')} · {t('projectSources')}
                  </div>
                  <div className={css.list}>
                    {Object.entries(preview.files).map(([p, d]) => (
                      <div key={p}>
                        <small>{t(d === null ? 'codingCreate' : 'codingModify')}</small>　{p}
                      </div>
                    ))}
                  </div>
                  <small>{t('codingReady')}</small>
                  <small>{t('codingLimits')}</small>
                  <label>
                    <Checkbox
                      disabled={busy}
                      checked={grant}
                      onChange={(e) => allow(e.target.checked)}
                    />
                    {t('codingGrant')}
                  </label>
                  <label>
                    <Checkbox
                      disabled={busy}
                      checked={checks}
                      onChange={(e) => verify(e.target.checked)}
                    />
                    {t('codingCheck')}
                  </label>
                </>
              )}
              {page === 'progress' &&
                (data && job ? (
                  <>
                    {stale && <p role="alert">{t('codingExpired')}</p>}
                    <strong role="status">
                      {codingStatus(job, t, data.order.length - job.total)}
                    </strong>
                    <small>
                      {data.spec.backend} ·{' '}
                      {active ? (
                        <Elapsed start={data.started} t={t} />
                      ) : (
                        new Date(data.updated).toLocaleString()
                      )}
                    </small>
                    {active && <p>{t('solutionBackground')}</p>}
                    <div className={css.list}>
                      {data.order.map((id, i) => {
                        const checkpoint = data.steps[i];
                        return (
                          <div key={id}>
                            <strong>{name(id)}</strong>{' '}
                            {checkpoint ? (
                              <small> · {t('codingDone')}</small>
                            ) : i === finished && active ? (
                              <small> · {t('codingActive')}</small>
                            ) : null}
                            {checkpoint && (
                              <div className={css.receipt}>
                                <p>{checkpoint.summary}</p>
                                <small>
                                  {t('codingPassed')} · {checkpoint.digest.slice(0, 12)} ·{' '}
                                  {checkpoint.tokens === null
                                    ? t('codingUsage')
                                    : checkpoint.tokens + ' Token'}
                                </small>
                                <small>{checkpoint.paths.join(' · ')}</small>
                                <details>
                                  <DisclosureSummary>
                                    {t('ruleProofs')} · {checkpoint.groups.length}
                                  </DisclosureSummary>
                                  {checkpoint.groups.map((g, n) => (
                                    <p key={n}>
                                      {g.path} · L{g.line}　{g.detail}
                                      <br />
                                      {g.codes.join(' · ')}
                                    </p>
                                  ))}
                                </details>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {data.files.length > 0 && (
                      <>
                        <strong>
                          {t(job.status === 'succeeded' ? 'crOriginal' : 'codingChanges')}
                        </strong>
                        {data.files.map((f) => (
                          <Button key={f.path} variant="value" shape="row" onClick={() => show(f)}>
                            {f.path}
                          </Button>
                        ))}
                      </>
                    )}
                    <small>{t('codingLimits')}</small>
                  </>
                ) : (
                  !failed && <span>{t('loading')}</span>
                ))}
              {(error || item?.error) && <p role="alert">{error || item?.error}</p>}
            </div>
          </StageSurface>
        )
      )}
    </>
  );
}
