import * as React from 'react';
import type { TaskPlan } from '../shared/taskPlan';
import { FILE_LIMIT } from '../shared/coding';
import { DeliveryContext } from './deliveryContext';
import { closure, consumers, suggested } from './batch';
import { taskNo } from './TaskReview';
import { activateRow, Button } from './Controls';
import { Modal } from './Modal';
import type { Translate } from './locale';
import css from './task-plan.module.css';

export function BatchTools({
  plan,
  revision,
  selected,
  choose,
  onCoding,
  t,
}: {
  plan: TaskPlan;
  revision: number;
  selected: string[];
  choose: (ids: string[]) => void;
  onCoding: () => void;
  t: Translate;
}) {
  const delivery = React.useContext(DeliveryContext);
  const [visible, open] = React.useState(false);
  const included = closure(plan, selected);
  const paths = suggested(plan, included).split('\n').filter(Boolean);
  const direct = plan.tasks.filter((x) => selected.includes(x.id)).map((x) => x.id);
  const waiting = consumers(plan, included);
  const state = delivery?.page?.state;
  const drafts = state?.drafts ?? [];
  const saved = drafts.some((d) => d.revision === revision && d.selected.join() === direct.join());
  const disabled = !direct.length || !!delivery?.busy;
  const name = (id: string) => {
    const i = plan.tasks.findIndex((x) => x.id === id);
    return i === -1 ? id.slice(0, 8) : taskNo(i);
  };
  return (
    <>
      <div className={css.bar}>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => choose(direct.length ? [] : plan.tasks.map((x) => x.id))}
        >
          {t(direct.length ? 'batchClear' : 'batchAll')}
        </Button>
        <span>
          {t('batchDirect')} {direct.length} · {t('batchPrerequisites')}{' '}
          {included.size - direct.length} · {t('batchLeft')} {plan.tasks.length - included.size}
        </span>
        {state && (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || saved || drafts.length >= 16}
              onClick={() =>
                void delivery?.commit({ action: 'draft', plan: revision, selected: direct })
              }
            >
              {t(saved ? 'batchSaved' : 'batchSave')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => open(true)}>
              {t('viewBatchDrafts')} · {drafts.length}
            </Button>
          </>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={
            disabled || state?.paused || state?.reason === 'running' || paths.length > FILE_LIMIT
          }
          onClick={() => {
            delivery?.select({ revision, ids: direct });
            onCoding();
          }}
        >
          {t('batchCheck')} · {included.size}
        </Button>
      </div>
      {paths.length > FILE_LIMIT ? (
        <p className={css.note}>{t('batchLimit')}</p>
      ) : (
        waiting.length > 0 && (
          <div className={css.note}>
            {t('batchConsumers')} · {waiting.map((x) => name(x.id)).join('、')}
          </div>
        )
      )}
      {visible && (
        <Modal title={t('batchDrafts')} t={t} busy={delivery?.busy} onClose={() => open(false)}>
          <p>{t('batchInfo')}</p>
          {!drafts.length && <p>{t('batchEmpty')}</p>}
          {drafts.map((d) => {
            const mapped = d.selected.every((id) => plan.tasks.some((x) => x.id === id));
            const same = d.revision === revision && d.version === plan.version;
            return (
              <div className={css.row} key={d.id} onClick={activateRow}>
                <strong>
                  #{d.id} · v{d.revision} · {d.selected.map(name).join('、')}
                </strong>
                <p>
                  {t('codingOrder')} · {d.order.map(name).join(' → ')}
                </p>
                {!same && <p>{t(mapped ? 'batchRemap' : 'batchStale')}</p>}
                <Button
                  data-row-action
                  size="sm"
                  variant="outline"
                  disabled={!mapped || delivery?.busy}
                  onClick={() => {
                    choose(d.selected);
                    open(false);
                  }}
                >
                  {t('batchRestore')}
                </Button>
                <Button
                  size="sm"
                  tone="danger"
                  variant="ghost"
                  disabled={delivery?.busy}
                  onClick={() => void delivery?.commit({ action: 'drop', id: d.id })}
                >
                  {t('batchDrop')}
                </Button>
              </div>
            );
          })}
        </Modal>
      )}
    </>
  );
}
