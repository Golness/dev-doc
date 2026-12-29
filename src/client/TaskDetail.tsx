import { WORKTREE } from '../shared/solution';
import * as React from 'react';
import { DisclosureSummary } from './Controls';
import type { PlanPage, TaskPlan, CodingTask } from '../shared/taskPlan';
import type { SolutionTarget } from '../shared/solution';
import type { request } from './api';
import type { Translate } from './locale';
import { SolutionEvidence } from './SolutionEvidence';
import { TaskLinks } from './TaskReview';
import css from './task-plan.module.css';

export function TaskDetail({
  plan,
  page,
  task,
  t,
  history,
  target,
  send,
  after,
  jump,
}: {
  plan: TaskPlan;
  page: PlanPage;
  task: CodingTask;
  t: Translate;
  history?: number;
  target: SolutionTarget;
  send: typeof request;
  after: string[];
  jump: (id: string) => void;
}) {
  const {
    state: { revision },
    design,
    requirement,
  } = page;
  const stale = plan.version !== page.baseline.version || plan.rulesRevision !== page.rulesRevision;
  const lines = requirement.split('\n'),
    chapters = design.split('\n');
  const links = (ids: string[]) => <TaskLinks plan={plan} t={t} ids={ids} jump={jump} />;
  return (
    <>
      <h2>{task.title}</h2>
      <p className={css.text}>{task.goal}</p>
      <h3>{t('planScope')}</h3>
      <div className={css.text}>{task.scope}</div>
      <h3>{t('planAcceptance')}</h3>
      <div className={css.acceptance}>{task.acceptance}</div>
      {task.coordination && (
        <>
          <h3>{t('planExternal')}</h3>
          <div className={css.text}>{task.coordination}</div>
        </>
      )}
      <div className={css.relations}>
        <div>
          <small>{t('planBefore')}</small>
          {links(task.dependsOn)}
        </div>
        <div>
          <small>{t('planAfter')}</small>
          {links(after)}
        </div>
      </div>
      <h3>{t('planInputs')}</h3>
      {task.points.map((n) => {
        const p = plan.points[n - 1];
        return (
          <details key={n}>
            <DisclosureSummary>
              R{n} · {p.title}
            </DisclosureSummary>
            {stale
              ? t('planStale')
              : p.lines.map((line) => (
                  <div key={line} className={css.text}>
                    L{line}　{lines[line - 1]}
                  </div>
                ))}
          </details>
        );
      })}
      {task.sections.map((n) => {
        const s = plan.sections[n - 1];
        return (
          <details key={n}>
            <DisclosureSummary>
              {t('writingDesign')} · {s.title} · L{s.line}
            </DisclosureSummary>
            <div className={css.text}>
              {stale
                ? t('planStale')
                : chapters
                    .slice(s.line - 1, (plan.sections[n]?.line ?? chapters.length + 1) - 1)
                    .join('\n')}
            </div>
          </details>
        );
      })}
      {task.sources.map((n) => (
        <SolutionEvidence
          key={revision + '-' + n}
          plan={{ revision, ...(history ? { history } : {}) }}
          target={target}
          jobId={plan.reference}
          source={plan.evidence[n - 1]}
          number={n}
          send={send}
          t={t}
        />
      ))}
      {task.codes.length > 0 && (
        <p>
          {t('planCodes')} · {task.codes.join(' · ')}
        </p>
      )}
      <small>
        {plan.branch} · {plan.head.slice(0, 12)} · {plan.backend} ·{' '}
        {plan.roots.includes(WORKTREE) ? t('projectSources') : plan.roots.join(' / ')}
      </small>
    </>
  );
}
