import { DeliveryContext, DeliveryDiscovery } from './deliveryContext';
import * as React from 'react';
import { parseJob } from '../shared/agentJobs';
import { parsePlanPage, type TaskPlanCommand, type PlanPage } from '../shared/taskPlan';
import type { SolutionTarget } from '../shared/solution';
import type { request } from './api';
import type { DocumentDrafts } from './drafts';
import type { Translate } from './locale';
import { errorText, isRuleBlock } from './errors';
import { AppError } from '../shared/errors';
import { SolutionContext, usePlanningDirty } from './solutionTasks';

export interface PlanningProps {
  target: SolutionTarget;
  workspace: string;
  t: Translate;
  send?: typeof request;
  drafts: DocumentDrafts;
  onSolution?: () => void;
}
type Dialog =
  | 'approve'
  | 'edit'
  | 'add'
  | 'remove'
  | 'coverage'
  | 'dependencies'
  | 'confirm'
  | 'handoff'
  | 'history'
  | 'compare';

export function useTaskPlan({
  target,
  workspace,
  t,
  send,
  drafts,
}: PlanningProps & { send: typeof request }) {
  const { workspaceId, expectedProjectPath, directory, path } = target;
  const [page, setPage] = React.useState<PlanPage>();
  const [history, view] = React.useState<number>();
  const [requestId, reload] = React.useReducer((x: number) => x + 1, 0);
  const [refreshing, setRefreshing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [failure, fail] = React.useState<AppError | string>('');
  const error = typeof failure === 'string' ? failure : errorText(failure, t);
  const needsRules = failure instanceof AppError && isRuleBlock(failure.code);
  const [dialog, open] = React.useState<Dialog>();
  const [chosen, pick] = React.useState<string>();
  const [query, search] = React.useState('');
  const scope = React.useContext(SolutionContext);
  const discover = React.useContext(DeliveryDiscovery);
  const delivery = React.useContext(DeliveryContext);
  const track = scope?.track,
    forget = scope?.forget;
  const job = page?.state.job;
  const item = job ? scope?.items.get(job.id) : undefined;
  const action = React.useRef<AbortController>(undefined);
  const dirty = usePlanningDirty(drafts, workspace, target);
  const chooseLast = React.useRef(false);
  const common = React.useMemo(
    () => ({ operation: 'taskPlan' as const, workspaceId, expectedProjectPath, directory, path }),
    [workspaceId, expectedProjectPath, directory, path],
  );
  React.useEffect(() => () => action.current?.abort(), []);
  React.useEffect(() => {
    const ctl = new AbortController();
    const { signal } = ctl;
    fail('');
    void send({ ...common, action: 'inspect', ...(history ? { history } : {}) }, signal)
      .then((value) => {
        if (signal.aborted) return;
        const next = parsePlanPage(value);
        const j = next.state.job;
        if (j && !history) {
          if (!j.terminal || next.state.candidate)
            track?.({ job: j, target: common, workspace, planning: true });
          else forget?.(j.id);
        }
        if (chooseLast.current) {
          pick(next.state.record?.tasks.at(-1)?.id);
          chooseLast.current = false;
        }
        setPage(next);
      })
      .catch((e) => {
        if (!signal.aborted) fail(e instanceof AppError ? e : errorText(e, t));
      })
      .finally(() => {
        if (!signal.aborted) setRefreshing(false);
      });
    return () => ctl.abort();
  }, [send, t, common, workspace, track, forget, history, requestId]);
  const refresh = () => {
    open(undefined);
    setRefreshing(true);
    reload();
  };
  React.useEffect(() => {
    if (!history && job && !job.terminal && item?.job.terminal) reload();
  }, [history, job?.terminal, item?.job.terminal, job?.id]);
  const showVersion = (v?: number) => {
    setPage(undefined);
    view(v);
    search('');
    pick(undefined);
    refresh();
  };
  const close = () => {
    open(undefined);
    fail('');
  };
  async function commit(cmd: TaskPlanCommand) {
    if (action.current) return;
    const ctl = new AbortController();
    action.current = ctl;
    const { signal } = ctl;
    setBusy(true);
    fail('');
    try {
      const result = await send(cmd, signal);
      if (signal.aborted) return;
      if (cmd.action === 'generate') {
        const started = parseJob(result);
        if (job && job.id !== started.id) forget?.(job.id);
        track?.({ job: started, target, workspace, planning: true });
      } else if (
        !result ||
        typeof result !== 'object' ||
        !('saved' in result) ||
        result.saved !== true
      )
        throw Error();
      if (cmd.action === 'keep' || cmd.action === 'replace') forget?.(cmd.id);
      chooseLast.current = cmd.action === 'save' && cmd.tasks.some((x) => x.id.startsWith('new-'));
      if (cmd.action === 'save' || cmd.action === 'replace') search('');
      delivery?.reload();
      setPage(undefined);
      refresh();
      return {
        revision:
          typeof result === 'object' &&
          result &&
          'revision' in result &&
          typeof result.revision === 'number' &&
          Number.isSafeInteger(result.revision)
            ? result.revision
            : undefined,
      };
    } catch (e) {
      if (!signal.aborted) {
        // Another window may have obtained the writer since this plan was loaded.
        delivery?.reload();
        fail(e instanceof AppError ? e : errorText(e, t));
      }
    } finally {
      if (cmd.action === 'approve') discover?.(target.workspaceId);
      action.current = undefined;
      if (!signal.aborted) setBusy(false);
    }
  }

  return {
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
    busy: busy || refreshing,
    refreshing,
    commit,
    showVersion,
    refresh,
    close,
  };
}
