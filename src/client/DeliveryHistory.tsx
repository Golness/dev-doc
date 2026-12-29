import * as React from 'react';
import { Skeleton } from './StateGuide';
import type { SolutionTarget } from '../shared/solution';
import { parseBatchHistory, type DeliveryPage } from '../shared/delivery';
import { parsePlanPage } from '../shared/taskPlan';
import type { request } from './api';
import type { Translate } from './locale';
import { Modal } from './Modal';
import { activateRow, Button, DisclosureSummary } from './Controls';
import { errorText } from './errors';
import { TextDiff } from './TextDiff';
import { compareText } from './textReview';
import { TaskSummary } from './TaskReview';
import css from './delivery.module.css';

export function DeliveryHistory({
  page,
  target,
  send,
  t,
  close,
  plan,
}: {
  page: DeliveryPage;
  target: SolutionTarget;
  send: typeof request;
  t: Translate;
  close: () => void;
  plan: () => void;
}) {
  const [selected, select] = React.useState<{ run: string; version: number }>();
  const [history, show] = React.useState<number>();
  const [detail, set] = React.useState<ReturnType<typeof parseBatchHistory>>();
  const [record, read] = React.useState<ReturnType<typeof parsePlanPage>['state']>();
  const [file, view] = React.useState<number>();
  const [error, fail] = React.useState('');
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fail('');
    set(undefined);
    read(undefined);
    view(undefined);
    void (async () => {
      if (selected && !history) {
        const data = parseBatchHistory(
          await send({ ...target, ...selected, operation: 'delivery', action: 'history' }, signal),
        );
        if (!signal.aborted) set(data);
      } else if (page.state.plan) {
        const data = parsePlanPage(
          await send(
            {
              ...target,
              operation: 'taskPlan',
              action: 'inspect',
              ...(history ? { history } : {}),
            },
            signal,
          ),
        );
        if (!signal.aborted) read(data.state);
      }
    })().catch((e) => {
      if (!signal.aborted) fail(errorText(e, t));
    });
    return () => controller.abort();
  }, [selected, history, send, target, t, page.state.plan]);
  const item = file === undefined ? undefined : detail?.run.files[file];
  const back = () => {
    if (item) view(undefined);
    else if (history) show(undefined);
    else select(undefined);
  };
  return (
    <Modal
      title={t('chainHistory')}
      t={t}
      onClose={close}
      size={item ? 'full' : 'wide'}
      headerAction={
        selected || history ? (
          <Button variant="ghost" size="sm" onClick={back}>
            {t('chainBack')}
          </Button>
        ) : undefined
      }
    >
      {error && <p role="alert">{error}</p>}
      {item ? (
        <TextDiff
          comparison={compareText(item.before ?? '', item.after)}
          t={t}
          fileName={item.path}
          beforeLabel={t('codingOriginal')}
          afterLabel={'C' + selected?.version}
          onBack={back}
        />
      ) : history ? (
        record?.record ? (
          <TaskSummary t={t} plan={record.record} />
        ) : (
          !error && <Skeleton layout="list" label={t('loading')} />
        )
      ) : selected ? (
        detail ? (
          <>
            <p>
              {t('chainReadOnly')} · C{selected.version} · {detail.run.spec.backend}
            </p>
            <Button size="sm" onClick={() => show(detail.run.spec.revision)}>
              {t('viewHistory')} · v{detail.run.spec.revision}
            </Button>
            {detail.run.spec.resume && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  const run = detail.run.spec.resume;
                  if (run) select({ run, version: 1 });
                }}
              >
                {t('chainPrevious')}
              </Button>
            )}
            {detail.run.steps.map((entry, i) => (
              <p key={entry.task}>
                {i + 1}. {entry.summary}
              </p>
            ))}
            {detail.run.files.map((f, i) => (
              <div onClick={activateRow} className={css.inventory} key={f.path}>
                <Button
                  data-row-action
                  size="sm"
                  variant="ghost"
                  tone="business"
                  onClick={() => view(i)}
                >
                  {f.path}
                </Button>
              </div>
            ))}
            {detail.threads.map(({ finding, events }, i) => (
              <div className={css.path} key={i}>
                <b>
                  {finding.anchor.path} · L{finding.anchor.line}
                </b>
                <p>{finding.message}</p>
                {events.map((event, n) => (
                  <p key={n}>
                    C{event.version} · {event.text}
                  </p>
                ))}
              </div>
            ))}
          </>
        ) : (
          !error && <Skeleton layout="list" label={t('loading')} />
        )
      ) : (
        <>
          <p className={css.path}>
            {target.directory} / {target.path} · {t('chainReadOnly')}
          </p>
          {page.state.events.length > 0 && (
            <details>
              <DisclosureSummary>
                {t('chainActions')} · {page.state.events.length}
              </DisclosureSummary>
              {page.state.events.map((event, n) => (
                <div key={n} className={css.inventory}>
                  <span>{t('chainEvent_' + event.action)}</span>
                  <span>
                    {new Date(event.at).toLocaleString()} · {event.version.slice(0, 8)}
                    {event.plan > 0 ? ' · v' + event.plan : ''}
                  </span>
                </div>
              ))}
            </details>
          )}
          <div className={css.inventory}>
            <strong>{t('planHistory')}</strong>
            <Button size="sm" variant="ghost" onClick={plan}>
              {t('planCurrent')}
            </Button>
          </div>
          {record?.history.map((rev) => (
            <Button key={rev} size="sm" variant="outline" onClick={() => show(rev)}>
              v{rev}
            </Button>
          ))}
          <p>
            <strong>
              {t('chainBatches')} · {page.state.runs.length}
            </strong>
          </p>
          {page.state.runs.length === 0 && <p>{t('chainNoRun')}</p>}
          {page.state.runs.map((r) => (
            <div onClick={activateRow} key={r.id} className={css.inventory}>
              <span>
                {new Date(r.updated).toLocaleString()} · v{r.revision} · {r.done}/{r.total} ·{' '}
                {t('chainRun_' + r.status)}
              </span>
              <div className={css.modes}>
                {Array.from({ length: r.version }, (_, i) => (
                  <Button
                    size="sm"
                    variant="outline"
                    key={i}
                    data-row-action={r.version === 1 || undefined}
                    onClick={() => select({ run: r.id, version: i + 1 })}
                  >
                    C{i + 1}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </>
      )}
    </Modal>
  );
}
