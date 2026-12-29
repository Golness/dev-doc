import { needsRuleReview } from '../shared/applicableRules';
import { ruleAnalysisFailed } from './ruleDiagnostics';
import { Select } from './Select';
import * as React from 'react';
import { parseDelivery, type DeliveryPage, type DeliveryChange } from '../shared/delivery';
import { parseSolutionPage, type SolutionTarget } from '../shared/solution';
import { parsePlanPage } from '../shared/taskPlan';
import { AppError } from '../shared/errors';
import { activateRow, Button } from './Controls';
import { Modal } from './Modal';
import { errorText, isRuleBlock } from './errors';
import { WORKTREE } from '../shared/solution';
import { PlanningScope } from './PlanningScope';
import { DeliveryHistory } from './DeliveryHistory';
import type { Translate } from './locale';
import type { Stage } from './workTabs';
import type { request } from './api';
import type { DocumentDrafts } from './drafts';
import { DeliveryContext, type BatchSelection } from './deliveryContext';
import { usePlanningDirty, SolutionContext } from './solutionTasks';
import { useWorkspaceTasks } from './WorkspaceTasks';
import { useRuleSchedule, RuleContext, emptyRules, ruleKey } from './ruleRuns';
import { stageTitles } from './StageNavigation';
import css from './delivery.module.css';

function destination({ state }: DeliveryPage): Stage {
  switch (state.next) {
    case 'delivered':
      return 'delivery';
    case 'solutionDecision':
    case 'solution':
    case 'incompatible':
      return 'solution';
    case 'requirement':
    case 'rules':
    case 'coding':
      return state.next;
    case 'running':
    case 'paused':
      return state.stage;
    default:
      return 'taskPlan';
  }
}

export function DeliveryBar({
  target,
  workspace,
  t,
  stage,
  onStage,
  drafts,
  send,
  children,
  initial,
  consumed,
  locked,
}: React.PropsWithChildren<{
  target: SolutionTarget;
  workspace: string;
  t: Translate;
  stage: Stage;
  onStage: (s: Stage) => void;
  drafts: DocumentDrafts;
  send?: typeof request;
  initial?: 'auto' | 'take';
  consumed: () => void;
  locked: boolean;
}>) {
  const { workspaceId, directory, path, expectedProjectPath } = target;
  const common = React.useMemo(
    () => ({ workspaceId, directory, path, expectedProjectPath }),
    [workspaceId, directory, path, expectedProjectPath],
  );
  const modeId = React.useId();
  const [dialog, open] = React.useState<'take' | 'auto' | 'history'>();
  const [batch, select] = React.useState<BatchSelection>();
  const [page, update] = React.useState<DeliveryPage>();
  const [failure, fail] = React.useState<string | AppError>('');
  const error = typeof failure === 'string' ? failure : errorText(failure, t);
  const [busy, setBusy] = React.useState(false);
  const [version, reload] = React.useReducer((i: number) => i + 1, 0);
  const action = React.useRef<AbortController>(undefined);
  const dirty = usePlanningDirty(drafts, workspace, target);
  const schedule = useRuleSchedule();
  const track = React.useContext(SolutionContext)?.track;
  const { useRules = emptyRules } = React.useContext(RuleContext);
  const rule = useRules((rows) => rows.get(ruleKey(workspace, common)));
  const signature = useWorkspaceTasks()
    .filter(
      ({ destination: d }) =>
        d &&
        d.workspace.id === workspaceId &&
        d.workspace.path === workspace &&
        d.directory === directory &&
        d.project === expectedProjectPath &&
        d.path === path,
    )
    .map((x) => x.id + x.phase)
    .join('|');
  React.useEffect(() => () => action.current?.abort(), []);
  React.useEffect(() => {
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, []);
  React.useEffect(() => {
    if (initial && page) {
      open(initial);
      consumed();
    }
  }, [initial, page, consumed]);
  React.useEffect(() => {
    if (!send || busy) return;
    const controller = new AbortController(),
      { signal } = controller;
    void send({ ...common, operation: 'delivery', action: 'inspect' }, signal)
      .then(async (raw) => {
        if (signal.aborted) return;
        const data = parseDelivery(raw);
        update(data);
        const { reason, stage: s } = data.state;
        if (
          !track ||
          !['running', 'candidate'].includes(reason) ||
          (s !== 'solution' && s !== 'taskPlan') ||
          s === stage
        )
          return;
        const result = await send({ ...common, operation: s, action: 'inspect' }, signal);
        if (signal.aborted) return;
        const job =
          s === 'solution' ? parseSolutionPage(result).job : parsePlanPage(result).state.job;
        if (job) track({ job, target: common, workspace, planning: s === 'taskPlan' });
      })
      .catch((e) => {
        if (!signal.aborted) {
          fail(e instanceof AppError ? e : errorText(e, t));
          update(undefined);
        }
      });
    return () => controller.abort();
  }, [send, common, workspace, t, stage, version, signature, dirty, busy, rule?.phase, track]);
  const close = () => {
    open(undefined);
    fail('');
  };
  async function commit(change: DeliveryChange) {
    if (!page || !send || action.current) return false;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    fail('');
    try {
      const raw = await send(
        {
          ...common,
          operation: 'delivery',
          revision: page.state.revision,
          stamp: page.stamp,
          ...change,
        },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      const next = parseDelivery(raw);
      update(next);
      if (change.action === 'auto' || (change.action === 'resume' && next.granted))
        schedule(common);
      return true;
    } catch (cause) {
      if (!controller.signal.aborted) fail(cause instanceof AppError ? cause : errorText(cause, t));
      return false;
    } finally {
      action.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  // Refresh only the displayed projection. Closing the panel never owns delivery execution.
  React.useEffect(() => {
    if (!page?.granted || busy || dirty || error || page.failed || page.state.paused || !send)
      return;
    // Pause and resume events do not replace the owner’s last authorization.
    const permission = page.state.events.find(
      ({ action }) => action === 'auto' || action === 'step' || action.startsWith('allow'),
    );
    if (!permission?.action.startsWith('allow')) return;
    const latest = page.state.runs[0];
    if (page.state.next === 'delivered' || latest?.review?.ready) return;
    const timer = setTimeout(reload, page.state.reason === 'running' ? 2500 : 10000);
    return () => clearTimeout(timer);
  }, [page, busy, dirty, error, send]);
  const state = page?.state;
  const loading = rule?.phase === 'queued' || rule?.phase === 'running';
  const analysisFailed =
    rule?.phase === 'failed' || (rule?.phase === 'done' && ruleAnalysisFailed(rule));
  const pending = page?.pending || (rule?.phase === 'done' && needsRuleReview(rule));
  const blockedByRules = isRuleBlock(failure instanceof AppError ? failure.code : page?.failed);
  const needsRules = analysisFailed || pending || loading || blockedByRules;
  const paused = state?.paused;
  const limited = dirty || busy || locked;
  const needsGrant =
    state?.automatic &&
    !page?.granted &&
    ['rules', 'solution', 'approve', 'plan'].includes(state.next);
  // A fresh grant can retry initial generation. Later stages must use their own controls.
  const canRestart =
    state &&
    page &&
    (state.next === 'solution' ||
      state.next === 'plan' ||
      (state.reason === 'failed' &&
        ((state.next === 'solutionDecision' && !page.hasDesign) ||
          (state.next === 'planDecision' && !state.plan))));
  const where = page ? destination(page) : stage;
  const showStatus = dirty || paused || (!needsRules && !needsGrant && where === stage);
  const next =
    analysisFailed && !dirty && !paused
      ? 'ruleProgressFailed'
      : dirty
        ? 'solutionUnsaved'
        : paused
          ? state?.reason === 'running' || loading
            ? 'chainPausing'
            : state.stage === 'coding' && state.reason === 'interrupted'
              ? 'chainPausedBatch'
              : 'chainPaused'
          : loading
            ? 'chainParsing'
            : blockedByRules
              ? 'next_rules'
              : pending
                ? 'chainReview'
                : needsGrant
                  ? 'chainGrant'
                  : !page?.baseline.matched
                    ? 'solutionBranch'
                    : 'next_' + state?.next;
  const go = () => {
    close();
    onStage(needsRules ? 'rules' : where);
  };
  const jump = () => {
    if (needsGrant && !needsRules) open('auto');
    else go();
  };
  const message = error || (page?.failed ? errorText(new AppError(page.failed), t) : '');
  const notices = state?.impact.map((x) => t('change_' + x)).join(' · ');
  return (
    <DeliveryContext.Provider value={{ page, busy: limited, batch, select, reload, commit }}>
      {send && page && state ? (
        <div className={css.progress}>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || locked}
            onClick={() => {
              reload();
              open('take');
            }}
          >
            {t('chainTake')}
          </Button>
          {showStatus ? (
            <span role="status">{t(next)}</span>
          ) : needsRules && stage === 'rules' ? null : (
            <Button
              size="sm"
              variant="ghost"
              tone={analysisFailed ? 'danger' : 'business'}
              disabled={limited}
              onClick={jump}
            >
              {t(next)}
            </Button>
          )}
          {notices && (
            <Button
              variant="ghost"
              size="sm"
              tone="warning"
              tooltip={notices}
              onClick={() => open('take')}
            >
              {t('chainChanges')}
            </Button>
          )}
          <div className={css.modes}>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                reload();
                open('history');
              }}
            >
              {t('viewProgressHistory')}
            </Button>
            <Select
              id={modeId}
              t={t}
              label={t('chainMode')}
              placeholder={t('chainMode')}
              value={state.automatic ? 'auto' : 'step'}
              disabled={busy}
              options={[
                { value: 'step', label: t('chainStep'), title: t('chainStepHint') },
                {
                  value: 'auto',
                  label: t('chainAuto'),
                  title: t('chainAutoHint'),
                  disabled: limited || paused || !page.baseline.matched,
                },
              ]}
              onChange={(value) => {
                if (value === 'auto' && !state.automatic) open('auto');
                else if (value === 'step' && state.automatic) void commit({ action: 'step' });
              }}
            />
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || (paused && (limited || !page.baseline.matched))}
              onClick={() => void commit({ action: paused ? 'resume' : 'pause' })}
            >
              {t(paused ? 'chainResume' : 'chainPause')}
            </Button>
          </div>
          {!dialog && message && <small role="alert">{message}</small>}
          {!dialog && page.failed && !needsRules && !paused && page.baseline.matched && (
            <Button
              size="sm"
              variant="ghost"
              disabled={limited}
              onClick={() => (canRestart ? open('auto') : void commit({ action: 'step' }))}
            >
              {t(canRestart ? 'chainGrant' : 'chainManual')}
            </Button>
          )}
        </div>
      ) : send && error ? (
        <div className={css.progress}>
          <span>{t('chainUnavailable')}</span>
          <Button
            size="sm"
            variant="ghost"
            tooltip={error}
            onClick={() => {
              fail('');
              reload();
            }}
          >
            {t('chainRetry')}
          </Button>
          {blockedByRules && stage !== 'rules' && stage !== 'solution' && stage !== 'taskPlan' && (
            <Button size="sm" disabled={limited} onClick={go}>
              {t('next_rules')}
            </Button>
          )}
        </div>
      ) : null}
      {children}
      {page && state && dialog === 'auto' && (
        <PlanningScope
          key={page.stamp}
          t={t}
          page={page}
          workspace={workspace}
          target={common}
          busy={limited}
          error={message}
          close={close}
          start={(through) =>
            void commit({
              action: 'auto',
              roots: [WORKTREE],
              backend: page.backend,
              approved: true,
              ...(through !== 'draft' ? { through } : {}),
            }).then((ok) => {
              if (ok) close();
            })
          }
        />
      )}
      {page && state && dialog === 'take' && (
        <Modal
          title={t('chainTake')}
          t={t}
          onClose={close}
          busy={busy}
          footer={
            <Button
              disabled={limited || !page.hasDemand || !page.baseline.matched || paused}
              variant="primary"
              onClick={() =>
                void commit({ action: 'take' }).then((ok) => {
                  if (ok) go();
                })
              }
            >
              {t('chainContinue')} · {t(stageTitles[pending ? 'rules' : where])}
            </Button>
          }
        >
          <strong>{path}</strong>
          <p className={css.path}>
            {[workspace, expectedProjectPath, directory].join(' / ')}
            <br />
            {page.baseline.branch} · {page.baseline.head.slice(0, 12)} · {page.backend}
          </p>
          {(
            [
              [
                'requirement',
                dirty
                  ? 'verify'
                  : !page.hasDemand
                    ? 'missing'
                    : !page.baseline.matched
                      ? 'redo'
                      : 'reuse',
              ],
              ['rules', pending ? 'verify' : page.ready ? 'reuse' : 'missing'],
              [
                'solution',
                !page.hasDesign
                  ? state.stage === 'solution' && state.reason === 'candidate'
                    ? 'verify'
                    : 'missing'
                  : !page.compatible
                    ? 'redo'
                    : state.approved
                      ? 'reuse'
                      : 'verify',
              ],
              [
                'taskPlan',
                !state.plan
                  ? 'missing'
                  : !state.current
                    ? 'redo'
                    : state.confirmed
                      ? 'reuse'
                      : 'verify',
              ],
              [
                'coding',
                !state.runs.length
                  ? 'missing'
                  : state.runs[0].revision !== state.plan || !state.current
                    ? 'redo'
                    : 'verify',
              ],
            ] as const
          ).map(([s, status]) => (
            <div onClick={activateRow} key={s} className={css.inventory}>
              <Button
                data-row-action
                size="sm"
                variant="ghost"
                disabled={locked}
                onClick={() => {
                  close();
                  onStage(s);
                }}
              >
                {t(stageTitles[s])}
              </Button>
              <span data-attention={status === 'redo' || status === 'verify'}>
                {t('chain_' + status)}
              </span>
            </div>
          ))}
          {notices && (
            <p>
              {notices} ·{' '}
              {t(state.impact.every((x) => x === 'rules') ? 'chainRulesOnly' : 'chainImpact')}
            </p>
          )}
          <p>{t(next)}</p>
          {message && <p role="alert">{message}</p>}
        </Modal>
      )}
      {send && page && dialog === 'history' && (
        <DeliveryHistory
          page={page}
          target={common}
          send={send}
          t={t}
          close={close}
          plan={() => {
            close();
            onStage('taskPlan');
          }}
        />
      )}
    </DeliveryContext.Provider>
  );
}
