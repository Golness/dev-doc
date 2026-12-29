import * as React from 'react';
import { parseJob } from '../shared/agentJobs';
import { defaults } from '../shared/defaults';
import { SolutionContext } from './solutionTasks';
import { DeliveryDiscovery } from './deliveryContext';
import { parseOverview, type Summary } from '../shared/overview';
import type { Workspace } from '../shared/workspace';
import type { Api } from './api';
import type { WorkTabs } from './workTabs';
import { useWorkspaceTasks } from './WorkspaceTasks';
import {
  aggregate,
  currentFlow,
  matches,
  nextTodo,
  workspaceKey,
  type Filter,
  type PageData,
} from './overviewModel';

type Props = {
  api: Api;
  workspaces: Workspace[];
  tabs: WorkTabs;
  visible: boolean;
};
async function loadWorkspace(
  send: NonNullable<Api['request']>,
  workspaceId: string,
  signal: AbortSignal,
): Promise<PageData> {
  const rows: Summary[] = [];
  let after = 0,
    project: string | undefined;
  do {
    const page = parseOverview(
      await send({ operation: 'deliveryOverview', workspaceId, after }, signal),
      after,
    );
    signal.throwIfAborted();
    if (project !== undefined && project !== page.project) throw new Error('PROJECT_CHANGED');
    project = page.project;
    rows.push(...page.summary.rows);
    after = page.summary.next;
  } while (after);
  return { project, rows };
}
function useOverview({ api, workspaces, tabs, visible }: Props) {
  const tasks = useWorkspaceTasks();
  const solutions = React.useContext(SolutionContext);
  const track = solutions?.track;
  const known = React.useRef(solutions?.items);
  known.current = solutions?.items;
  const [data, setData] = React.useState(() => new Map<string, PageData | null>());
  const [busy, loading] = React.useState(false);
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  const [query, search] = React.useState('');
  const [scope, choose] = React.useState('');
  const [filter, select] = React.useState<Filter>('ongoing');
  const position = React.useRef({ top: 0, id: '' });
  const [requests, discover] = React.useReducer(
    (old: Map<string, number>, id: string) => new Map(old).set(id, (old.get(id) ?? 0) + 1),
    new Map<string, number>(),
  );
  const loaded = React.useRef(new Map<string, string>());
  const stamps = workspaces.map((w) =>
    JSON.stringify([
      revision,
      visible,
      requests.get(w.id),
      tasks
        .filter((task) => task.destination?.workspace.id === w.id)
        .map((task) => [task.id, task.phase])
        .sort(),
    ]),
  );
  const signature = JSON.stringify(stamps);
  React.useEffect(() => {
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);
  React.useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    const send = api.request;
    const queue = workspaces
      .map((workspace, i) => ({ workspace, stamp: stamps[i] }))
      .filter(({ workspace, stamp }) => loaded.current.get(workspaceKey(workspace)) !== stamp);
    const visibleKeys = new Set(workspaces.map(workspaceKey));
    for (const key of loaded.current.keys()) if (!visibleKeys.has(key)) loaded.current.delete(key);
    let retry = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      while (queue.length && send && !signal.aborted) {
        const item = queue.shift();
        if (!item) break;
        const { workspace, stamp } = item;
        const page = await loadWorkspace(send, workspace.id, signal).catch(() => null);
        if (!signal.aborted) setData((old) => new Map(old).set(workspaceKey(workspace), page));
        if (!track || !page) continue;
        // One discovery at a time per workspace reader. AgentProgress owns all subsequent polling.
        for (const row of page.rows) {
          const { job: id, stage, directory, path } = row;
          if (signal.aborted) return;
          if (!id || known.current?.has(id) || (stage !== 'solution' && stage !== 'taskPlan'))
            continue;
          try {
            const job = parseJob(
              await send(
                { operation: 'getAgentJob', workspaceId: workspace.id, id, after: 0 },
                signal,
              ),
            );
            if (job.id !== id) throw new Error('JOB_MISMATCH');
            if (!signal.aborted && !known.current?.has(id)) {
              track({
                job,
                target: {
                  workspaceId: workspace.id,
                  expectedProjectPath: page.project,
                  directory,
                  path,
                },
                workspace: workspace.path,
                planning: stage === 'taskPlan',
              });
            }
          } catch {
            if (row.reason === 'running') retry = true;
          }
        }
        if (!signal.aborted) loaded.current.set(workspaceKey(workspace), stamp);
      }
    };
    loading(true);
    setData(
      (old) =>
        new Map(
          workspaces.flatMap((w) => {
            const key = workspaceKey(w),
              page = old.get(key);
            return page === undefined ? [] : [[key, page] as const];
          }),
        ),
    );
    void Promise.all([read(), read()]).finally(() => {
      if (!signal.aborted) {
        loading(false);
        if (retry) timer = setTimeout(refresh, defaults.polling.jobBackoffMs);
      }
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [workspaces, api.request, signature, revision, visible, track]);
  const rows = aggregate(workspaces, data, tabs, tasks);
  const current = currentFlow(rows, tabs);
  const needle = query.trim().toLocaleLowerCase();
  const workspace = workspaces.find((w) => workspaceKey(w) === scope);
  const scoped = rows.filter(
    (r) =>
      (!workspace || workspace.id === r.workspace.id) &&
      [r.name, r.directory, r.path, r.workspace.title, r.project].some((s) =>
        s.toLocaleLowerCase().includes(needle),
      ),
  );
  const reset = () => {
    search('');
    choose('');
    select('ongoing');
  };
  return {
    discover,
    busy,
    rows,
    workspaces,
    workspace,
    query,
    search,
    choose,
    filter,
    select,
    reset,
    refresh,
    position,
    unavailable: workspaces.filter((w) => data.get(workspaceKey(w)) === null),
    count: (value: Filter) => scoped.filter((r) => matches(r, value)).length,
    todo: rows.filter((r) => matches(r, 'todo')).length,
    current,
    next: nextTodo(scoped, current),
    filtered: scoped.filter((r) => matches(r, filter)),
  };
}

export type Overview = ReturnType<typeof useOverview>;
export function OverviewScope({
  children,
  ...props
}: Props & { children: (result: Overview) => React.ReactNode }) {
  const model = useOverview(props);
  return (
    <DeliveryDiscovery.Provider value={model.discover}>
      {children(model)}
    </DeliveryDiscovery.Provider>
  );
}
