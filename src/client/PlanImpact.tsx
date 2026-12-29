import * as React from 'react';
import { DisclosureSummary } from './Controls';
import type { PlanPage, TaskPlan } from '../shared/taskPlan';
import type { Translate } from './locale';
import { TaskLinks } from './TaskReview';
import { consumers } from './batch';
import css from './task-plan.module.css';

export function PlanImpact({
  plan,
  page,
  t,
  jump,
}: {
  plan: TaskPlan;
  page: PlanPage;
  t: Translate;
  jump: (id: string) => void;
}) {
  const { points, sections, all } = page.impact ?? {
    points: [],
    sections: [],
    all: plan.version !== page.baseline.version || page.rulesRevision !== plan.rulesRevision,
  };
  const direct = plan.tasks.filter(
    (task) =>
      all ||
      task.points.some((n) => points.includes(n)) ||
      task.sections.some((n) => sections.includes(n)),
  );
  const ids = new Set(direct.map((x) => x.id));
  const after = consumers(plan, ids);
  const files = new Set(
    [...direct, ...after].flatMap((x) => x.sources.map((n) => plan.evidence[n - 1].path)),
  );
  return (
    <details className={css.note}>
      <DisclosureSummary>
        {t('chainChanges')} · {plan.version.slice(0, 8)} → {page.baseline.version.slice(0, 8)}
      </DisclosureSummary>
      {all && <p>{t('batchFullReview')}</p>}
      {page.rulesRevision !== plan.rulesRevision && <p>{t('chainRulesOnly')}</p>}
      {points.map((n) => (
        <p key={n}>
          R{n} · {plan.points[n - 1]?.title}
        </p>
      ))}
      {sections.map((n) => (
        <p key={n}>
          §{n} · {plan.sections[n - 1]?.title}
        </p>
      ))}
      {ids.size > 0 && (
        <p>
          {t('batchImpacted')} · <TaskLinks plan={plan} t={t} jump={jump} ids={[...ids]} />
        </p>
      )}
      {after.length > 0 && (
        <p>
          {t('batchConsumers')} ·{' '}
          <TaskLinks plan={plan} t={t} jump={jump} ids={after.map((x) => x.id)} />
        </p>
      )}
      {files.size > 0 && (
        <p>
          {t('batchFiles')} · {[...files].join(' · ')}
        </p>
      )}
    </details>
  );
}
