import * as React from 'react';
import { activateRow, Button } from './Controls';
import type { AgentTask } from './AgentTaskTray';
import type { Translate } from './locale';
import { useNoticeTimer } from './useNoticeTimer';
import css from './agent-status.module.css';

function Update({ task, t, dismiss }: { task: AgentTask; t: Translate; dismiss: () => void }) {
  const duration =
    task.phase === 'failed' ? 0 : task.phase === 'review' || task.attention ? 8000 : 6000;
  const handlers = useNoticeTimer(task.id, duration, dismiss);
  const review = task.phase === 'done' && task.review;
  return (
    <div onClick={activateRow} role="status" className={css.update} {...handlers}>
      <strong>{task.label}</strong>
      <span>
        {task.location} · {task.title}
      </span>
      <div>
        {task.jump && (
          <Button
            data-row-action
            size="sm"
            onClick={() => {
              dismiss();
              if (review) review();
              else task.jump?.();
            }}
          >
            {t(review ? 'taskGoReview' : 'taskJump')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={dismiss}>
          {t('taskDismissNotice')}
        </Button>
      </div>
    </div>
  );
}

// Notifications refer to live tasks by ID. Clearing a notice never acknowledges or stops a task.
export function TaskUpdates({
  tasks,
  open,
  show,
  t,
}: {
  tasks: readonly AgentTask[];
  open: boolean;
  show: () => void;
  t: Translate;
}) {
  const prior = React.useRef(new Map<string, string>());
  const [pending, setPending] = React.useState<string[]>([]);
  React.useEffect(() => {
    const changed = tasks.filter(
      (task) =>
        !task.atSource &&
        ['running', 'active', 'queued'].includes(prior.current.get(task.id) ?? '') &&
        (task.phase === 'failed' ||
          task.phase === 'review' ||
          task.attention ||
          (task.phase === 'done' && task.current)),
    );
    const next = new Map(tasks.map((task) => [task.id, task.phase]));
    prior.current = next;
    setPending((previous) => {
      const keep = open
        ? []
        : previous.filter((id) => {
            const phase = next.get(id);
            return (
              !tasks.some((item) => item.id === id && item.atSource) &&
              phase &&
              !['running', 'active', 'queued', 'stopped'].includes(phase)
            );
          });
      const ids = open ? [] : [...new Set([...changed.map((task) => task.id), ...keep])];
      return ids.length === previous.length && ids.every((id, i) => previous[i] === id)
        ? previous
        : ids;
    });
  }, [tasks, open]);
  if (open || !pending.length) return null;
  return (
    <div className={css.updates}>
      {pending.slice(0, 3).map((id) => {
        const task = tasks.find((item) => item.id === id);
        return (
          task && (
            <Update
              key={id}
              task={task}
              t={t}
              dismiss={() => setPending((current) => current.filter((value) => value !== id))}
            />
          )
        );
      })}
      {pending.length > 3 && (
        <Button size="sm" onClick={show}>
          {t('taskOverflow', { count: pending.length - 3 })}
        </Button>
      )}
    </div>
  );
}
