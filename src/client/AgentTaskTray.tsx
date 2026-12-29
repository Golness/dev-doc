import { TaskUpdates } from './TaskUpdates';
import { useOutsideDismiss } from './surfaceEvents';
import * as React from 'react';
import { AgentRunStatus } from './AgentRunStatus';
import { ActionBar } from './ActionBar';
import { activateRow, Button, DisclosureSummary } from './Controls';
import { Icon } from './Icon';
import type { Translate } from './locale';
import type { SubagentAddress } from '../shared/agentRun';
import css from './agent-status.module.css';

type Progress = Omit<React.ComponentProps<typeof AgentRunStatus>, 't' | 'embedded'>;

/** Sources own execution and cancellation. The tray receives presentation data only. */
export type AgentTask = {
  id: string;
  feature: string;
  group?: string;
  jump?: () => void;
  retry?: () => void;
  review?: () => void;
  title: string;
  location: string;
  current: boolean;
  attention?: boolean;
  atSource?: boolean;
  label: string;
} & (
  | { phase: 'running'; progress: Progress }
  | { phase: 'queued' | 'active'; stop: () => void; stopLabel: string }
  | { phase: 'review' }
  | { phase: 'done' | 'failed' | 'stopped'; message?: string; dismiss: () => void }
);

export type OpenSubagent = (address: SubagentAddress) => void;

function TaskRow({
  task,
  t,
  openSubagent,
}: {
  task: AgentTask;
  t: Translate;
  openSubagent?: OpenSubagent;
}) {
  const address = task.phase === 'running' && task.progress.run.activity?.subagent;
  return (
    <article
      onClick={activateRow}
      className={css.task}
      aria-label={[task.feature, task.location, task.title].join(' / ')}
      data-phase={task.phase}
    >
      <ActionBar
        placement="row"
        leading={
          <div className={css.titleLine}>
            <span className={css.feature}>{task.feature}</span>
            <strong data-devdoc-tip={task.title}>{task.title}</strong>
          </div>
        }
      >
        {address && openSubagent && (
          <Button variant="ghost" tone="business" size="sm" onClick={() => openSubagent(address)}>
            {t('taskSubagent')}
          </Button>
        )}
        {task.jump && (
          <Button data-row-action variant="ghost" size="sm" onClick={task.jump}>
            {t('taskJump')}
          </Button>
        )}
        {task.review && (
          <Button variant="ghost" tone="business" size="sm" onClick={task.review}>
            {t(task.phase === 'done' ? 'taskGoReview' : 'taskReadReview')}
          </Button>
        )}
        {task.retry && (
          <Button variant="ghost" tone="business" size="sm" onClick={task.retry}>
            {t('taskRetry')}
          </Button>
        )}
        {'dismiss' in task && (
          <Button variant="ghost" size="sm" onClick={task.dismiss}>
            {t('taskDismiss')}
          </Button>
        )}
      </ActionBar>
      <div className={css.location} data-devdoc-tip={task.location}>
        {task.location}
      </div>
      {task.phase === 'running' ? (
        <AgentRunStatus embedded t={t} {...task.progress} />
      ) : (
        <div className={css.outcome}>
          <span role="status">{task.label}</span>
          {(task.phase === 'queued' || task.phase === 'active') && (
            <Button tone="warning" size="sm" onClick={task.stop}>
              {task.stopLabel}
            </Button>
          )}
        </div>
      )}
      {'message' in task && task.message && <p className={css.description}>{task.message}</p>}
    </article>
  );
}

export function AgentTaskTray({
  tasks,
  t,
  openSubagent,
}: {
  tasks: readonly AgentTask[];
  t: Translate;
  openSubagent?: OpenSubagent;
}) {
  const [open, setOpen] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const [height, resize] = React.useState(300);
  const drag = React.useRef<{ y: number; height: number }>(undefined);
  const constrain = (value: number) => resize(Math.max(140, Math.min(720, Math.round(value))));
  const root = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const id = React.useId();
  useOutsideDismiss(open, root, () => setOpen(false));
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  // Progress events can change snapshot insertion order. Keep controls under the pointer.
  const ordered = [...tasks].sort((a, b) => Number(b.current) - Number(a.current));
  const running = ordered
    .filter((task) => task.phase === 'running')
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        a.progress.run.startedAt - b.progress.run.startedAt ||
        a.id.localeCompare(b.id),
    );
  const queued = ordered.filter((task) => task.phase === 'queued');
  const reviews = ordered.filter((task) => task.phase === 'review');
  const history = ordered.filter((task) => 'dismiss' in task);
  const ongoing = ordered.filter((task) => task.phase === 'active');
  const runningCount = running.length + ongoing.length;
  const active = [...running, ...ongoing, ...queued];
  const localHistory = history.filter((task) => task.current);
  const pending = history.filter((task) => task.phase === 'done' && task.review);
  const lastTask =
    !active.length && !reviews.length
      ? (pending.find((task) => task.atSource) ??
        (localHistory.length === 1
          ? localHistory[0]
          : pending.length === 1
            ? pending[0]
            : undefined))
      : undefined;
  const directReview = lastTask?.phase === 'done' && lastTask.review;
  const label =
    active.length > 1
      ? t('taskActive', { count: active.length })
      : (active[0]?.label ??
        (reviews.length
          ? t('tasksReview', { count: reviews.length })
          : (lastTask?.label ?? t('taskHistory'))));
  const row = (task: AgentTask) => (
    <TaskRow
      key={task.id}
      openSubagent={
        openSubagent &&
        ((address) => {
          close();
          openSubagent(address);
        })
      }
      task={
        task.jump
          ? {
              ...task,
              retry:
                task.retry &&
                (() => {
                  close();
                  task.retry?.();
                }),
              review:
                task.review &&
                (() => {
                  close();
                  task.review?.();
                }),
              jump: () => {
                close();
                task.jump?.();
              },
            }
          : task
      }
      t={t}
    />
  );
  return (
    <div
      ref={root}
      className={css.tray}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      {directReview && (
        <Button
          variant="ghost"
          tone="business"
          size="sm"
          className={css.reviewTrigger}
          aria-haspopup="dialog"
          tooltip={lastTask.location + ' · ' + lastTask.title}
          onClick={() => {
            setOpen(false);
            directReview();
          }}
        >
          <span>{label}</span>
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        ref={trigger}
        aria-label={directReview ? t('taskTitle') : undefined}
        tooltip={directReview ? t('taskTitle') : undefined}
        tone={lastTask?.phase === 'failed' ? 'danger' : 'neutral'}
        className={css.trigger}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {active.length > 0 && <span className={css.pulse} aria-hidden="true" />}
        {!directReview && <span>{label}</span>}
        <Icon kind="chevronRight" size={14} />
      </Button>
      <TaskUpdates tasks={tasks} open={open} show={() => setOpen(true)} t={t} />
      {open && (
        // DSH redirects pointer focus to the dock pane outside a control or tabindex boundary.
        <section
          id={id}
          tabIndex={-1}
          aria-label={t('taskTitle')}
          className={css.trayPanel}
          data-expanded={expanded}
          style={expanded ? { height } : undefined}
        >
          {expanded && (
            <div
              className={css.resize}
              role="separator"
              aria-orientation="horizontal"
              aria-label={t('taskHeight')}
              tabIndex={0}
              aria-valuemin={140}
              aria-valuemax={720}
              aria-valuenow={height}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                drag.current = {
                  y: e.clientY,
                  height: e.currentTarget.parentElement?.clientHeight ?? height,
                };
              }}
              onPointerMove={(e) => {
                if (drag.current) constrain(drag.current.height + drag.current.y - e.clientY);
              }}
              onLostPointerCapture={() => {
                drag.current = undefined;
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault();
                  constrain(height + (e.key === 'ArrowUp' ? 20 : -20));
                }
              }}
            />
          )}

          <header>
            <strong>{t('taskTitle')}</strong>
            {runningCount > 0 && <span>{t('taskRunning', { count: runningCount })}</span>}
            {queued.length > 0 && <span>{t('taskWaiting', { count: queued.length })}</span>}
            <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
              {t(expanded ? 'taskFloat' : 'taskExpand')}
            </Button>
            <Button size="sm" variant="ghost" onClick={close}>
              {t('taskCollapse')}
            </Button>
          </header>
          <div className={css.taskList}>
            {active.map(row)}
            {reviews.map(row)}
            {history.length > 0 &&
              (active.length || reviews.length ? (
                <details className={css.history}>
                  <DisclosureSummary>
                    {t('taskHistory')} · {history.length}
                  </DisclosureSummary>
                  {history.map(row)}
                </details>
              ) : (
                history.map(row)
              ))}
          </div>
        </section>
      )}
    </div>
  );
}
