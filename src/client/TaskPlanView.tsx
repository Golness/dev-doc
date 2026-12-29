import { PlanImpact } from './PlanImpact';
import { BatchTools } from './BatchTools';
import { DeliveryContext } from './deliveryContext';
import { closure, consumers, suggested } from './batch';
import { Select } from './Select';
import { CodingAction } from './CodingAction';
import { SearchField } from './SearchField';
import * as React from 'react';
import { ruleGaps, TASK_LIMIT, type CodingTask } from '../shared/taskPlan';
import { taskGraph } from '../shared/taskGraph';
import { request } from './api';
import { activateRow, Button, Checkbox, DisclosureSummary } from './Controls';
import { Skeleton, StateGuide } from './StateGuide';
import { ReadStateGuide } from './ReadStateGuide';
import { Modal } from './Modal';
import { TaskDetail } from './TaskDetail';
import { useTaskPlan, type PlanningProps } from './useTaskPlan';
import { taskStatus } from './solutionTasks';
import { WORKTREE } from '../shared/solution';
import { TaskEditor } from './TaskEditor';
import { TaskChecks, TaskSummary, TaskLinks, taskNo } from './TaskReview';
import css from './task-plan.module.css';

export function TaskPlanView({
  target,
  workspace,
  t,
  send = request,
  drafts,
  onSolution,
  onRules,
  onSettings,
  coding,
  onPlan,
  onCoding,
}: PlanningProps & {
  coding: boolean;
  onPlan: () => void;
  onCoding: () => void;
  onSettings?: () => void;
  onRules: () => void;
}) {
  const {
    common,
    page,
    history,
    job,
    item,
    scope,
    dirty,
    dialog,
    open,
    chosen,
    pick,
    query,
    search,
    error,
    needsRules,
    busy,
    refreshing,
    commit,
    showVersion,
    refresh,
    close,
  } = useTaskPlan({ target, workspace, t, send, drafts });
  const delivery = React.useContext(DeliveryContext);
  const [filterBy, setFilter] = React.useState('all');
  const id = React.useId();
  const { path, directory } = target;
  if (!page)
    return error ? (
      <ReadStateGuide
        error={error}
        t={t}
        onRetry={refresh}
        onClose={needsRules ? onRules : history ? () => showVersion() : onSolution}
        closeLabel={needsRules ? t('next_rules') : undefined}
      />
    ) : (
      <Skeleton layout="plan" label={t('loading')} />
    );
  const { baseline, state, available, backend, design, requirement } = page;
  const { revision, record: plan, confirmed, candidate, approved } = state;
  const { version, head, branch } = baseline;
  const base = { ...common, version, revision };
  const subject = path.replace(/-?需求文档\.md$/, '') || directory;
  const waiting = !!job && !job.terminal && !history;
  const status =
    job && !history && job.status !== 'succeeded' ? taskStatus(item?.job ?? job, t) : '';
  const locked =
    !coding && delivery?.page?.state.writer
      ? t('writerActive', { id: delivery.page.state.writer })
      : dirty
        ? t('solutionUnsaved')
        : !baseline.matched
          ? t('solutionBranch')
          : !requirement.trim()
            ? t('ruleMissingInput')
            : !design.trim()
              ? t('planMissing')
              : !page.compatible
                ? t('planHead')
                : '';
  const changed = plan && plan.version === version && page.rulesRevision !== plan.rulesRevision;
  const stale = plan && (plan.version !== version || changed);
  if (coding)
    return plan && confirmed !== null && !history ? (
      <CodingAction
        onBack={onPlan}
        key={JSON.stringify([workspace, target, revision])}
        target={common}
        plan={plan}
        revision={revision}
        send={send}
        workspace={workspace}
        t={t}
        blocked={
          (delivery?.page?.state.paused ? t('chainPaused') : '') ||
          locked ||
          (stale || !approved || candidate || waiting || busy ? t('planStale') : '')
        }
      />
    ) : (
      <StateGuide
        kind="select"
        title={t('codingNeedsPlan')}
        message={locked || t('codingNeedsPlanHint')}
      >
        <Button variant="primary" onClick={onPlan}>
          {t('returnTasks')}
        </Button>
      </StateGuide>
    );
  const readonly =
    !!history || !!confirmed || !!candidate || waiting || !!stale || !!locked || busy || !approved;
  const ready = !locked && approved && available && !candidate && !waiting;
  const approve = (
    <Button variant="primary" disabled={busy || !!locked} onClick={() => open('approve')}>
      {t('planCheck')}
    </Button>
  );
  const split = (
    <Button
      variant={plan ? 'outline' : 'primary'}
      disabled={busy || !ready || delivery?.page?.state.paused}
      onClick={() =>
        void commit({
          ...base,
          action: 'generate',
          backend,
          approved: true,
          roots: [WORKTREE],
          key: crypto.getRandomValues(new Uint32Array(4)).join('-'),
        })
      }
    >
      {t(plan ? 'planRedo' : 'planSplit')}
    </Button>
  );
  const stop = item && waiting && (
    <Button
      tone="warning"
      disabled={item.job.status === 'cancelling'}
      onClick={() => scope?.stop(item)}
    >
      {t('planStop')}
    </Button>
  );
  const back = (
    <Button variant="ghost" onClick={onSolution}>
      {t('writingDesign')}
    </Button>
  );
  const retry = (
    <Button variant="ghost" onClick={refresh} disabled={busy}>
      {t(refreshing ? 'loading' : 'refresh')}
    </Button>
  );
  const reviewRules = needsRules && (
    <Button size="sm" onClick={onRules}>
      {t('next_rules')}
    </Button>
  );
  const alert = error && (
    <p role="alert">
      {error} {reviewRules}
    </p>
  );
  const settings = !available && !locked && onSettings && (
    <Button size="sm" onClick={onSettings}>
      {t('settings')}
    </Button>
  );
  const modalProps = { t, onClose: close, busy };
  const shared =
    dialog === 'approve' ? (
      <Modal
        {...modalProps}
        size="wide"
        showCancel
        title={t('planCheck')}
        footer={
          <Button
            disabled={!!locked || busy}
            variant="primary"
            onClick={() => void commit({ ...common, version, action: 'approve' })}
          >
            {t('planApprove')}
          </Button>
        }
      >
        <p>
          {branch} · {head.slice(0, 12)} · {version.slice(0, 12)}
        </p>
        <details>
          <DisclosureSummary>{t('rulesDoc')}</DisclosureSummary>
          <div className={css.text}>{requirement}</div>
        </details>
        <h3>{t('writingDesign')}</h3>
        <div className={css.text}>{design}</div>
        {alert}
      </Modal>
    ) : null;
  if (!plan)
    return (
      <>
        <StateGuide
          kind={waiting ? 'loading' : error || locked || status ? 'error' : 'search'}
          subject={subject}
          title={
            status || (!design ? t('planMissing') : !approved ? t('planCheck') : t('planReady'))
          }
          message={
            error ||
            item?.error ||
            (waiting
              ? t('solutionBackground')
              : locked && design
                ? locked
                : !design
                  ? t('solutionIntro')
                  : !approved
                    ? t('planManual')
                    : !available
                      ? t('solutionUnavailable')
                      : t('planInfo'))
          }
        >
          {!waiting && !!design && (approved ? split : approve)}
          {reviewRules || back}
          {stop}
          {approved && !waiting && settings}
          {(waiting || locked || status || error || !available) && retry}
        </StateGuide>
        {shared}
      </>
    );
  const graph = taskGraph(plan.tasks, plan.points.length);
  const filter = query.toLowerCase().trim();
  const tasks = plan.tasks;
  const batching = !!confirmed && !history && !stale && !locked && approved && !candidate;
  const selected =
    delivery?.batch?.revision === revision ? delivery.batch.ids : tasks.map((row) => row.id);
  const included = closure(plan, selected);
  const blockedIds = new Set([...graph.cycles.flat(), ...graph.missing, ...graph.incomplete]);
  for (const row of consumers(plan, blockedIds)) blockedIds.add(row.id);
  const matches = tasks.filter(
    (task, i) =>
      (filterBy === 'all' ||
        (filterBy === 'blocked' && blockedIds.has(task.id)) ||
        (filterBy === 'remaining' && !included.has(task.id)) ||
        (filterBy === 'included' && included.has(task.id)) ||
        task.points.some((n) => 'R' + n === filterBy)) &&
      [taskNo(i), task.title, ...task.points.map((n) => 'R' + n + ' ' + plan.points[n - 1].title)]
        .join(' ')
        .toLowerCase()
        .includes(filter),
  );
  const task =
    matches.find((row) => row.id === chosen) ??
    matches[0] ??
    tasks.find((row) => row.id === chosen) ??
    tasks[0];
  const jump = (id: string) => {
    pick(id);
    setFilter('all');
    search('');
    close();
  };
  const after = task
    ? tasks.filter((row) => row.dependsOn.includes(task.id)).map((row) => row.id)
    : [];
  const links = (ids: string[]) => <TaskLinks plan={plan} t={t} ids={ids} jump={jump} />;
  const save = (next: CodingTask[]) => void commit({ ...base, action: 'save', tasks: next });

  const handoff = dialog === 'handoff' || dialog === 'confirm';
  const gaps = ruleGaps(plan);
  const confirmable = !readonly && graph.ok && !gaps.length;
  const compare = (action: 'keep' | 'replace') =>
    job && void commit({ ...base, action, id: job.id });
  const warning = locked || (changed ? t('planRules') : stale ? t('planStale') : '');
  const current = !history;
  return (
    <section className={css.page}>
      <header className={css.header}>
        <div className={css.group}>
          <strong>{subject}</strong>
          <span className={css.badge} data-confirmed={!!confirmed}>
            {t(confirmed ? 'planConfirmed' : 'planDraft')} · v{revision}
          </span>
          {state.history.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => open('history')}>
              {t('viewHistory')}
            </Button>
          )}
        </div>
        <div className={css.group}>
          {history ? (
            <Button onClick={() => showVersion()}>{t('planCurrent')}</Button>
          ) : candidate ? (
            <Button variant="primary" onClick={() => open('compare')}>
              {t('planDiff')}
            </Button>
          ) : waiting ? (
            stop
          ) : !approved && design ? (
            approve
          ) : confirmed && !stale ? (
            <Button
              disabled={!!locked || busy}
              onClick={() => void commit({ ...base, action: 'revise' })}
            >
              {t('planRevise')}
            </Button>
          ) : (
            split
          )}
          {!readonly && (
            <Button disabled={tasks.length >= TASK_LIMIT} onClick={() => open('add')}>
              {t('planAdd')}
            </Button>
          )}
          {current &&
            confirmed !== null &&
            (!batching || !delivery?.page || delivery.page.state.runs.length > 0) && (
              <Button
                variant="outline"
                onClick={() => {
                  delivery?.select(undefined);
                  onCoding();
                }}
              >
                {t(delivery?.page?.state.writer ? 'writerView' : 'enterCode')}
              </Button>
            )}
          {confirmed ? (
            <Button variant="outline" onClick={() => open('handoff')}>
              {t('planHandoff')}
            </Button>
          ) : (
            !readonly && (
              <Button variant="primary" disabled={!confirmable} onClick={() => open('confirm')}>
                {t('planConfirm')}
              </Button>
            )
          )}
        </div>
      </header>
      {(warning || error || status || (current && candidate) || (!available && !confirmed)) && (
        <div className={css.note} role="status">
          {error ||
            item?.error ||
            warning ||
            (candidate ? t('planNewReady') : status || t('solutionUnavailable'))}{' '}
          {!dialog && (reviewRules || (locked && back))}
          {!confirmed && settings}
        </div>
      )}
      {(stale || changed) && <PlanImpact plan={plan} page={page} t={t} jump={jump} />}
      <div className={css.bar}>
        <span>
          {tasks.length} {t('planCount')}
        </span>
        <Button
          size="sm"
          tone={graph.uncovered.length ? 'warning' : 'business'}
          variant="ghost"
          onClick={() => open('coverage')}
        >
          {t('viewCoverage')} · {plan.points.length - graph.uncovered.length}/{plan.points.length}
        </Button>
        <Button
          size="sm"
          tone={graph.cycles.length ? 'warning' : 'business'}
          variant="ghost"
          onClick={() => open('dependencies')}
        >
          {t('viewDependencies')}
          {graph.cycles.length ? ' · ' + t('planCycle') : ''}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} aria-busy={refreshing} onClick={refresh}>
          {t(refreshing ? 'loading' : 'refresh')}
        </Button>
      </div>
      {!stale && !!gaps.length && (
        <div className={css.note} role="alert">
          {t('ruleUnassigned')} · {gaps.length}　{gaps.join(' · ')}
        </div>
      )}
      {!stale && (!!plan.batch.length || !!plan.suspects.length) && (
        <details className={css.note}>
          <DisclosureSummary>
            {t('ruleBatch')} · {plan.batch.length}　{t('ruleSuspects')} · {plan.suspects.length}
          </DisclosureSummary>
          {plan.batch.length > 0 && <p>{plan.batch.join(' · ')}</p>}
          {plan.suspects.map((s) => (
            <p key={s.code}>
              {s.code} · E{s.source}　{s.reason}
            </p>
          ))}
        </details>
      )}
      {batching && (
        <BatchTools
          plan={plan}
          t={t}
          revision={revision}
          selected={selected}
          choose={(ids) => delivery?.select({ revision, ids })}
          onCoding={onCoding}
        />
      )}
      {!readonly && !graph.ok && (
        <div className={css.note} role="status">
          {t('planConfirmBlocked')}
        </div>
      )}
      <div className={css.body}>
        <nav className={css.nav} aria-label={t('planTab')}>
          <SearchField
            inline
            value={query}
            onChange={search}
            label={t('planFilter')}
            clearLabel={t('clearSearch')}
          />
          <Select
            id={id}
            label={t('batchFilter')}
            placeholder={t('batchFilter')}
            value={filterBy}
            onChange={setFilter}
            t={t}
            options={[
              { value: 'all', label: t('batchAllTasks') },
              { value: 'blocked', label: t('batchBlocked') },
              ...(batching
                ? [
                    { value: 'included', label: t('batchIncluded') },
                    { value: 'remaining', label: t('batchLater') },
                  ]
                : []),
              ...plan.points.map((point, i) => ({
                value: 'R' + (i + 1),
                label: 'R' + (i + 1) + ' · ' + point.title,
              })),
            ]}
          />
          {matches.map((row) => (
            <div onClick={activateRow} className={css.batchRow} key={row.id}>
              {batching && (
                <Checkbox
                  aria-label={taskNo(tasks.indexOf(row)) + ' ' + row.title}
                  checked={included.has(row.id)}
                  disabled={included.has(row.id) && !selected.includes(row.id)}
                  onChange={(e) =>
                    delivery?.select({
                      revision,
                      ids: e.target.checked
                        ? [...selected, row.id]
                        : selected.filter((id) => id !== row.id),
                    })
                  }
                />
              )}
              <Button
                data-row-action
                variant="ghost"
                shape="row"
                aria-pressed={row === task}
                onClick={() => pick(row.id)}
              >
                <span className={css.item}>
                  <small>
                    {taskNo(tasks.indexOf(row))}　{row.points.map((n) => 'R' + n).join(' · ')}
                  </small>
                  <b>{row.title}</b>
                  {batching && included.has(row.id) && !selected.includes(row.id) && (
                    <small>{t('codingAuto')}</small>
                  )}
                </span>
              </Button>
            </div>
          ))}
          {!matches.length && <p>{t('planEmpty')}</p>}
        </nav>
        {task && (
          <div className={css.main} key={task.id}>
            <article>
              <div className={css.heading}>
                <small>
                  {taskNo(tasks.indexOf(task))}　{task.points.map((n) => 'R' + n).join(' · ')}
                </small>
                {!readonly && (
                  <div className={css.group}>
                    <Button size="sm" variant="ghost" onClick={() => open('edit')}>
                      {t('planEdit')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      tone="danger"
                      tooltip={tasks.length === 1 ? t('planCannotRemove') : undefined}
                      disabled={tasks.length === 1}
                      onClick={() => open('remove')}
                    >
                      {t('planRemove')}
                    </Button>
                  </div>
                )}
              </div>
              <TaskDetail
                plan={plan}
                task={task}
                t={t}
                target={target}
                send={send}
                page={page}
                history={history}
                after={after}
                jump={jump}
              />
            </article>
          </div>
        )}
      </div>
      {shared}
      {(dialog === 'edit' || dialog === 'add') && (
        <TaskEditor
          {...modalProps}
          plan={plan}
          close={close}
          original={dialog === 'edit' ? task : undefined}
          error={error}
          save={(next) => {
            if (!readonly)
              save(dialog === 'add' ? [...tasks, next] : tasks.map((x) => (x === task ? next : x)));
          }}
        />
      )}
      {dialog === 'remove' && task && (
        <Modal
          {...modalProps}
          title={t('planRemove')}
          size="compact"
          showCancel
          footer={
            <Button
              tone="danger"
              disabled={readonly}
              onClick={() =>
                save(
                  tasks
                    .filter((x) => x !== task)
                    .map((x) => ({ ...x, dependsOn: x.dependsOn.filter((id) => id !== task.id) })),
                )
              }
            >
              {t('planRemove')}
            </Button>
          }
        >
          <strong>{task.title}</strong>
          <p>{t('planRemoveImpact')}</p>
          <p>
            {t('batchCheckFiles')} ·{' '}
            {suggested(
              plan,
              new Set([task.id, ...consumers(plan, new Set([task.id])).map((x) => x.id)]),
            )}
          </p>
          <p>
            {t('batchGap')} ·{' '}
            {task.points
              .filter((n) => graph.coverage[n - 1].length === 1)
              .map((n) => 'R' + n)
              .join('、') || '—'}
          </p>
          {consumers(plan, new Set([task.id])).length > after.length && (
            <p>
              {t('batchConsumers')} · {links(consumers(plan, new Set([task.id])).map((x) => x.id))}
            </p>
          )}
          {after.length > 0 && (
            <>
              <p>{t('planUnlink')}</p>
              {links(after)}
            </>
          )}
          {alert}
        </Modal>
      )}
      {(dialog === 'dependencies' || dialog === 'coverage') && (
        <Modal {...modalProps} title={t(dialog === 'coverage' ? 'planCoverage' : 'planDeps')}>
          <TaskChecks plan={plan} coverage={dialog === 'coverage'} t={t} jump={jump} />
        </Modal>
      )}
      {handoff && (
        <Modal
          {...modalProps}
          showCancel={dialog === 'confirm'}
          title={t(dialog === 'confirm' ? 'planConfirm' : 'planHandoff')}
          size="wide"
          footer={
            dialog === 'confirm' ? (
              <>
                <Button
                  disabled={!confirmable || delivery?.page?.state.paused}
                  onClick={() =>
                    void commit({ ...base, action: 'confirm' }).then((ok) => {
                      if (ok?.revision) {
                        delivery?.select({
                          revision: ok.revision,
                          ids: plan.tasks.map((x) => x.id),
                          preview: true,
                        });
                        onCoding();
                      }
                    })
                  }
                >
                  {t('batchConfirmAll')}
                </Button>
                <Button
                  variant="primary"
                  disabled={!confirmable}
                  onClick={() => {
                    setFilter('all');
                    void commit({ ...base, action: 'confirm' });
                  }}
                >
                  {t('batchConfirmSome')}
                </Button>
              </>
            ) : undefined
          }
        >
          <strong>
            {subject} · v{revision}
          </strong>
          <div className={css.text}>
            {[workspace, target.expectedProjectPath, directory, path].join('/')}
            <br />
            {plan.branch} · {plan.head}
            <br />
            {plan.roots.includes(WORKTREE) ? t('projectSources') : plan.roots.join(' · ')}
          </div>
          <p>{confirmed ? new Date(confirmed).toLocaleString() : t('planFreeze')}</p>
          {warning && <p>{warning}</p>}
          <TaskChecks plan={plan} coverage={false} t={t} jump={jump} />
          <TaskSummary plan={plan} t={t} />
          {alert}
        </Modal>
      )}
      {dialog === 'history' && (
        <Modal {...modalProps} title={t('planHistory')}>
          {state.history.map((rev) => (
            <Button key={rev} variant="ghost" onClick={() => showVersion(rev)}>
              v{rev}
            </Button>
          ))}
        </Modal>
      )}
      {dialog === 'compare' && candidate && (
        <Modal
          {...modalProps}
          title={t('planDiff')}
          showCancel
          size="wide"
          footer={
            <>
              <Button disabled={busy} onClick={() => compare('keep')}>
                {t('planKeep')}
              </Button>
              <Button
                tone="danger"
                disabled={
                  busy ||
                  !!locked ||
                  !approved ||
                  candidate.version !== version ||
                  candidate.rulesRevision !== page.rulesRevision ||
                  candidate.base !== revision
                }
                onClick={() => compare('replace')}
              >
                {t('planReplace')}
              </Button>
            </>
          }
        >
          <p>{t('planCompare')}</p>
          <div className={css.editor}>
            <div>
              <strong>{t('planOld')}</strong>
              <TaskSummary plan={plan} t={t} />
            </div>
            <div>
              <strong>{t('planNew')}</strong>
              <TaskSummary plan={candidate} other={plan} t={t} />
            </div>
          </div>
          {alert}
        </Modal>
      )}
    </section>
  );
}
