import * as React from 'react';
import type { Translate } from './locale';
import { activateRow, Button } from './Controls';
import { Icon } from './Icon';
import { SearchField } from './SearchField';
import { Select } from './Select';
import { Segments } from './Segments';
import { Skeleton, StateGuide } from './StateGuide';
import { stages } from './workTabs';
import { stageTitles } from './StageNavigation';
import type { Overview } from './useOverview';
import { filters, priority, workspaceKey, type Flow } from './overviewModel';
import css from './delivery.module.css';

type Props = {
  model: Overview;
  t: Translate;
  disabled: boolean;
  open: (row: Flow, action?: boolean) => void;
};
function caption(row: Flow) {
  return [row.workspace.title, row.project, row.directory].join(' / ');
}
export function DemandSwitch({
  model: m,
  t,
  disabled,
  open,
  current,
}: Props & { current: string }) {
  const id = React.useId();
  if (!m.rows.some((row) => row.id !== current)) return null;
  return (
    <div className={css.switcher}>
      <div>
        <Select
          id={id}
          t={t}
          value=""
          placeholder={t('flowSwitch')}
          label={t('flowSwitch')}
          options={m.rows.map((row) => ({
            value: row.id,
            label: row.name + ' · ' + row.workspace.title + ' / ' + row.directory,
            title: caption(row),
            disabled: row.id === current,
          }))}
          disabled={disabled}
          searchable
          onChange={(value) => {
            const row = m.rows.find((r) => r.id === value);
            if (row) open(row);
          }}
        />
      </div>
      <Button
        variant="ghost"
        size="sm"
        tooltip={m.next?.name ?? t('flowNone')}
        disabled={disabled || !m.next}
        onClick={() => m.next && open(m.next, true)}
      >
        {t('flowNext')}
        <Icon kind="chevronRight" size={14} />
      </Button>
    </div>
  );
}

const labels = ['flowBlocked', 'flowTodo', 'flowRunning', 'flowPaused', 'flowActive'];
function actionKey(reason: Flow['reason']) {
  switch (reason) {
    case 'blocker':
    case 'review':
      return 'flowReview';
    case 'failed':
    case 'interrupted':
    case 'expired':
      return 'flowInspect';
    case 'candidate':
    case 'pending':
    case 'check':
      return 'flowCheck';
    case 'confirm':
      return 'flowPlan';
    case 'staleRules':
    case 'stalePlan':
      return 'flowInspect';
    case 'running':
      return 'flowProgress';
    case 'select':
      return 'flowSelect';
    default:
      return 'flowEnter';
  }
}
function Line({ row, t, open, disabled }: Omit<Props, 'model'> & { row: Flow }) {
  const { summary, stage, reason } = row;
  return (
    <li onClick={activateRow} className={css.row} data-rank={priority(reason)}>
      <div className={css.name}>
        <Button
          data-row-action
          variant="ghost"
          shape="link"
          tooltip={row.name}
          onClick={() => open(row)}
          disabled={disabled}
        >
          {row.name}
        </Button>
        <small data-devdoc-tip={caption(row)}>{caption(row)}</small>
      </div>
      <div className={css.phase}>
        <span>{t(stageTitles[stage])}</span>
      </div>
      <div className={css.state}>
        <strong>
          {t(reason === 'delivered' ? 'flowFilter_delivered' : labels[priority(reason)])}
        </strong>
        {((reason !== 'paused' && reason !== 'running') || row.parallel || row.dirty) && (
          <small>
            {[
              reason !== 'paused' && reason !== 'running' && t('flowReason_' + reason),
              row.parallel && t(stageTitles[row.parallel]) + ' · ' + t('flowReason_running'),
              row.dirty && reason !== 'draft' && t('statusUnsaved'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        )}
      </div>
      <div className={css.meta}>
        <span>
          {summary?.total
            ? reason === 'select' || stage === 'taskPlan'
              ? t('flowTasks', { count: summary.total })
              : t('flowBatch') + ' ' + summary.done + ' / ' + summary.total
            : '—'}
          {summary?.version ? ' · C' + summary.version : ''}
        </span>
        {summary?.updated ? <small>{new Date(summary.updated).toLocaleString()}</small> : null}
      </div>
      <Button
        tone="business"
        variant="ghost"
        shape="link"
        disabled={disabled}
        onClick={() => open(row, true)}
      >
        {t(actionKey(reason))}
        <Icon kind="chevronRight" size={14} />
      </Button>
    </li>
  );
}
export function DeliveryOverview({
  model: m,
  t,
  disabled,
  open,
  onStart,
  locateButton,
}: Props & { onStart: () => void; locateButton?: React.ReactNode }) {
  const id = React.useId();
  const list = React.useRef<HTMLOListElement>(null);
  const { position } = m;
  const first = React.useRef(true);
  React.useLayoutEffect(() => {
    if (!list.current) return;
    if (!first.current) {
      position.current = { top: 0, id: '' };
      list.current.scrollTop = 0;
      return;
    }
    first.current = false;
    list.current.scrollTop = position.current.top;
    const index = m.filtered.findIndex((r) => r.id === position.current.id);
    list.current.children[index]?.querySelector('button')?.focus({ preventScroll: true });
  }, [m.filter, m.query, m.workspace, position]);
  const resume = (row: Flow, action?: boolean) => {
    position.current = { id: row.id, top: list.current?.scrollTop ?? 0 };
    open(row, action);
  };
  const options = filters.map((value) => ({
    value,
    label: t('flowFilter_' + value) + ' ' + m.count(value),
  }));
  const empty = !m.rows.length && !m.query && !m.workspace && m.filter === 'ongoing';
  const unknown = m.unavailable.length > 0;
  return (
    <section className={css.overview} aria-label={t('flowTitle')}>
      <header className={css.head}>
        <div className={css.title}>
          <h2>{t('flowTitle')}</h2>
          <small>{t('flowRange', { count: m.workspaces.length })}</small>
          {locateButton}
          <Button
            variant="ghost"
            aria-label={t('refresh')}
            tooltip={t('refresh')}
            disabled={m.busy}
            onClick={m.refresh}
          >
            <Icon kind="refresh" size={16} />
          </Button>
        </div>
        <div className={css.tools}>
          <Select
            id={id}
            label={t('workspace')}
            value={m.workspace ? workspaceKey(m.workspace) : ''}
            placeholder={t('flowAll')}
            t={t}
            options={[
              { value: '', label: t('flowAll') },
              ...m.workspaces.map((w) => ({
                value: workspaceKey(w),
                label: m.workspaces.some((v) => v.id !== w.id && v.title === w.title)
                  ? w.path
                  : w.title,
                title: w.path,
              })),
            ]}
            onChange={m.choose}
          />
          <SearchField
            label={t('flowSearch')}
            clearLabel={t('clearSearch')}
            value={m.query}
            onChange={m.search}
          />
        </div>
      </header>
      <div className={css.filter}>
        <div className={css.full}>
          <Segments
            label={t('flowFilter')}
            options={options}
            value={m.filter}
            onChange={m.select}
          />
        </div>
        <div className={css.compact}>
          <Select
            id={id + '-filter'}
            label={t('flowFilter')}
            placeholder={t('flowFilter')}
            t={t}
            value={m.filter}
            options={options}
            onChange={(value) => {
              const f = filters.find((v) => v === value);
              if (f) m.select(f);
            }}
          />
        </div>
        {m.workspace || m.query ? (
          <Button size="sm" variant="ghost" onClick={m.reset}>
            {t('flowClear')}
          </Button>
        ) : (
          <small>{t('flowOrder')}</small>
        )}
      </div>
      {unknown && (!empty || m.busy) && (
        <div className={css.notice} role="status">
          <span>
            {t('flowUnknown')} · {m.unavailable.map((w) => w.title).join('、')}
          </span>
          <Button variant="ghost" size="sm" onClick={m.refresh} disabled={m.busy}>
            {t('refresh')}
          </Button>
        </div>
      )}
      {(!!m.filtered.length || m.busy) && (
        <div className={css.columns} aria-hidden="true">
          {['requirement', 'stageLabel', 'flowSituation', 'flowStats', 'flowAction'].map((key) => (
            <span key={key}>{t(key)}</span>
          ))}
        </div>
      )}
      {m.filtered.length ? (
        <ol ref={list} className={css.list}>
          {m.filtered.map((row) => (
            <Line key={row.id} row={row} t={t} open={resume} disabled={disabled} />
          ))}
        </ol>
      ) : m.busy ? (
        <Skeleton label={t('loading')}>
          {Array.from({ length: 5 }, (_, i) => (
            <div data-placeholder-row className={css.row} key={i}>
              <div className={css.name}>
                <i />
                <i />
              </div>
              <i className={css.phase} />
              <i className={css.state} />
              <i className={css.meta} />
              <i className={css.placeholderAction} />
            </div>
          ))}
        </Skeleton>
      ) : (
        <StateGuide
          kind={empty && unknown ? 'error' : empty ? 'select' : 'search'}
          title={t(empty ? (unknown ? 'flowUnknown' : 'flowEmpty') : 'flowNoMatch')}
          message={
            empty && unknown
              ? m.unavailable.map((w) => w.title).join('、')
              : t(
                  m.filter === 'delivered'
                    ? 'deliveryLimits'
                    : empty
                      ? 'flowStartHint'
                      : 'flowResetHint',
                )
          }
        >
          {empty && unknown ? (
            <Button onClick={m.refresh}>{t('refresh')}</Button>
          ) : empty ? (
            <Button variant="primary" disabled={disabled || !m.workspaces.length} onClick={onStart}>
              {t('flowStart')}
            </Button>
          ) : (
            <Button onClick={m.reset}>{t('flowReset')}</Button>
          )}
        </StateGuide>
      )}
    </section>
  );
}
