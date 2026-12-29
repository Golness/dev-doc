import * as React from 'react';
import { type CodingTask, type TaskPlan } from '../shared/taskPlan';
import { taskGraph } from '../shared/taskGraph';
import { activateRow, Button, DisclosureSummary } from './Controls';
import type { Translate } from './locale';
import css from './task-plan.module.css';

export const taskNo = (i: number) => 'T' + String(i + 1).padStart(2, '0');

export function TaskLinks({
  plan,
  ids,
  jump,
  t,
}: {
  plan: TaskPlan;
  ids: string[];
  jump: (id: string) => void;
  t: Translate;
}) {
  return ids.length ? (
    <span className={css.links}>
      {ids.map((id, i) => {
        const idx = plan.tasks.findIndex((x) => x.id === id);
        return (
          <Button
            data-row-action={ids.length === 1 || undefined}
            shape="link"
            key={i}
            size="sm"
            variant="ghost"
            tone="business"
            onClick={() => jump(id)}
          >
            {taskNo(idx)} · {plan.tasks[idx]?.title}
          </Button>
        );
      })}
    </span>
  ) : (
    <span>{t('planNone')}</span>
  );
}
export function TaskChecks({
  plan,
  t,
  coverage,
  jump,
}: {
  plan: TaskPlan;
  t: Translate;
  coverage: boolean;
  jump: (id: string) => void;
}) {
  const [gapsOnly, filter] = React.useState(false);
  const graph = taskGraph(plan.tasks, plan.points.length);
  const links = (ids: string[]) => <TaskLinks plan={plan} t={t} jump={jump} ids={ids} />;
  if (coverage)
    return (
      <>
        <p>{t('planTrace')}</p>
        <Button
          size="sm"
          variant="outline"
          aria-pressed={gapsOnly}
          disabled={!graph.uncovered.length}
          onClick={() => filter(!gapsOnly)}
        >
          {t('filterUncovered')} · {graph.uncovered.length}
        </Button>
        {plan.points.map(
          ({ title }, i) =>
            (!gapsOnly || !graph.coverage[i].length) && (
              <div onClick={activateRow} key={i} className={css.row}>
                <strong>
                  R{i + 1} · {title}
                </strong>
                {graph.coverage[i].length ? (
                  links(graph.coverage[i])
                ) : (
                  <b role="alert">{t('planGap')}</b>
                )}
              </div>
            ),
        )}
      </>
    );
  if (graph.cycles.length)
    return (
      <>
        {graph.cycles.map((ids, i) => (
          <div key={i} className={css.row}>
            <strong>{t('planCycle')}</strong>
            <div>
              {ids.map((id, n) => (
                <React.Fragment key={n}>
                  {n > 0 && ' → '}
                  {links([id])}
                </React.Fragment>
              ))}
            </div>
          </div>
        ))}
      </>
    );
  return (
    <>
      <p>{t('planGroups')}</p>
      {graph.groups.map((ids, i) => (
        <div onClick={activateRow} key={i} className={css.row}>
          <strong>{t('planLevel', { n: i + 1 })}</strong>
          {links(ids)}
        </div>
      ))}
    </>
  );
}
function summary(plan: TaskPlan, task: CodingTask, t: Translate) {
  return [
    [t('planGoal'), task.goal],
    [t('planScope'), task.scope],
    [t('planAcceptance'), task.acceptance],
    [t('planExternal'), task.coordination],
    [
      t('planBefore'),
      task.dependsOn.map((id) => plan.tasks.find((v) => v.id === id)?.title).join(' · '),
    ],
    [
      t('planPoints'),
      task.points
        .map((n) => {
          const p = plan.points[n - 1];
          return p.title + ' L' + p.lines.join(', ');
        })
        .join(' · '),
    ],
    [t('solutionChapters'), task.sections.map((n) => plan.sections[n - 1].title).join(' · ')],
    [
      t('planSources'),
      task.sources
        .map((n) => {
          const e = plan.evidence[n - 1];
          return e.path + ' L' + e.start + '–' + e.end;
        })
        .join(' · '),
    ],
    [t('planCodes'), task.codes.join(' · ')],
  ].filter(([, v]) => v);
}
export function TaskSummary({
  plan,
  other,
  t,
}: {
  plan: TaskPlan;
  other?: TaskPlan;
  t: Translate;
}) {
  return (
    <div className={css.list}>
      <small>
        {plan.branch} · {plan.head.slice(0, 12)} · {plan.version.slice(0, 12)}
      </small>
      {plan.tasks.map((task, i) => {
        const rows = summary(plan, task, t);
        // A name is only a visual aid. Proposals never inherit an existing task identity.
        const matches = other?.tasks.filter((x) => x.title === task.title);
        const previous =
          other &&
          matches?.length === 1 &&
          plan.tasks.filter((x) => x.title === task.title).length === 1
            ? summary(other, matches[0], t)
            : undefined;
        const label = !previous
          ? 'planAdded'
          : JSON.stringify(rows) === JSON.stringify(previous)
            ? 'planSame'
            : 'planChanged';
        return (
          <details key={task.id} className={css.row} open={!!other && label !== 'planSame'}>
            <DisclosureSummary>
              {taskNo(i)} · {task.title}
              {other && ' · ' + t(label)}
            </DisclosureSummary>
            {rows.map(([k, v]) => (
              <div key={k}>
                <small>{k}</small>
                <div>{v}</div>
              </div>
            ))}
          </details>
        );
      })}
      {other?.tasks
        .filter((x) => !plan.tasks.some((v) => v.title === x.title))
        .map((task) => (
          <p key={task.id}>
            {t('planRemoved')} · {task.title}
          </p>
        ))}
    </div>
  );
}
