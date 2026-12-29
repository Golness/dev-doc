import * as React from 'react';
import { Button, Checkbox } from './Controls';
import { DeliveryContext } from './deliveryContext';
import { Skeleton, StateGuide } from './StateGuide';
import type { Translate } from './locale';
import css from './delivery.module.css';
import type { Stage } from './workTabs';
import { stageTitles } from './StageNavigation';

export function BranchDelivery({
  t,
  locked,
  onStage,
}: {
  t: Translate;
  locked: boolean;
  onStage: (stage: Stage) => void;
}) {
  const flow = React.useContext(DeliveryContext);
  const page = flow?.page;
  const [checked, setChecked] = React.useState('');
  if (!flow || !page) return <Skeleton layout="list" label={t('loading')} />;
  const { state, baseline } = page;
  const run = state.runs[0];
  const receipt = state.release;
  const destination = state.destination;
  const branch = destination?.branch ?? baseline.branch;
  const delivered = receipt?.published && receipt.run === run?.id;
  const disabled = locked || flow.busy || !!state.writer || state.paused;
  const wrongBranch =
    !baseline.matched || (!destination && !baseline.branch.startsWith('feature/'));
  const available =
    run?.status === 'succeeded' &&
    run.review?.ready &&
    run.revision === state.plan &&
    state.confirmed &&
    state.current &&
    page.ready &&
    !wrongBranch;
  const prepared =
    receipt &&
    !receipt.published &&
    receipt.run === run?.id &&
    receipt.version === run.version &&
    receipt.base === baseline.head;
  const target = !page.hasDemand
    ? 'requirement'
    : !page.ready
      ? 'rules'
      : !page.hasDesign || !page.compatible
        ? 'solution'
        : !state.current || !state.confirmed || (run && run.revision !== state.plan)
          ? 'taskPlan'
          : 'coding';
  if (!delivered && (!available || !run))
    return (
      <StateGuide
        kind="select"
        title={t('deliveryPending')}
        message={
          wrongBranch
            ? t(baseline.matched ? 'deliveryPrerequisite' : 'solutionBranch')
            : target !== 'coding'
              ? t(state.paused ? 'chainPaused' : 'next_' + state.next)
              : run?.review?.partial
                ? t('reviewPartial')
                : run?.review?.coverage?.blocked.length
                  ? t('ruleBlocked') + ' · ' + run.review.coverage.blocked.join('、')
                  : run?.review && !run.review.ready
                    ? t('crNeedsReview') + ' · ' + run.review.rounds + '/5'
                    : t(destination ? 'tracePending' : 'deliveryPrerequisite')
        }
        subject={branch}
      >
        {wrongBranch ? (
          <Button variant="outline" disabled={locked} onClick={flow.reload}>
            {t('chainRetry')}
          </Button>
        ) : (
          <Button variant="outline" disabled={locked} onClick={() => onStage(target)}>
            {t(target === 'coding' ? 'enterCode' : stageTitles[target])}
          </Button>
        )}
      </StateGuide>
    );
  return (
    <section className={css.release}>
      <h2>{t(delivered ? 'localPublished' : 'stageDelivery')}</h2>
      <p>{t(delivered ? 'localOnly' : destination ? 'traceDelivery' : 'localExplain')}</p>
      <strong>{receipt && (prepared || delivered) ? receipt.branch : branch}</strong>
      <code>{receipt && (prepared || delivered) ? receipt.base : baseline.head}</code>
      {receipt && (prepared || delivered) && (
        <>
          <h3>
            {t('localCommit')} · C{receipt.version}
          </h3>
          <code>{receipt.commit}</code>
          <ul>
            {receipt.paths.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
          {delivered && (destination ? destination.moved : receipt.commit !== baseline.head) && (
            <p role="status">{t(destination ? 'traceMoved' : 'localMoved')}</p>
          )}
          {prepared && (
            <label>
              <Checkbox
                checked={checked === receipt.commit}
                onChange={(e) => setChecked(e.currentTarget.checked ? receipt.commit : '')}
              />
              {t('localChecks')}
            </label>
          )}
        </>
      )}
      <div className={css.tools}>
        <Button variant="outline" onClick={() => onStage('coding')}>
          {t('enterCode')}
        </Button>
        {!delivered && run && (
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() => {
              setChecked('');
              void flow.commit({ action: 'prepareRelease', run: run.id, version: run.version });
            }}
          >
            {t('localPrepare')}
          </Button>
        )}
        {prepared && receipt && (
          <Button
            disabled={disabled || !available || checked !== receipt.commit}
            onClick={() =>
              void flow.commit({
                action: 'publish',
                commit: receipt.commit,
                approved: true,
                checks: true,
              })
            }
          >
            {t('localPublish')}
          </Button>
        )}
      </div>
    </section>
  );
}
