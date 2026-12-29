import { designFor } from '../shared/documentNames';
import type { Workspace } from '../shared/workspace';
import type { Summary } from '../shared/overview';
import type { Destination, WorkspaceTask } from './taskModel';
import { tabKey, type WorkTabs } from './workTabs';

type Reason = Summary['reason'] | 'draft' | 'check';
export interface Flow extends Destination {
  id: string;
  tabId: string;
  parallel?: Destination['stage'];
  name: string;
  reason: Reason;
  dirty: boolean;
  summary?: Summary;
}
export type PageData = { project: string; rows: Summary[] };
export type Filter = 'ongoing' | 'todo' | 'running' | 'paused' | 'delivered';
export const filters: Filter[] = ['ongoing', 'todo', 'running', 'paused', 'delivered'];

export function priority(reason: Reason) {
  switch (reason) {
    case 'blocker':
    case 'failed':
    case 'expired':
      return 0;
    case 'pending':
    case 'staleRules':
    case 'stalePlan':
    case 'manual':
    case 'saved':
    case 'matched':
    case 'view':
    case 'select':
    case 'candidate':
    case 'review':
    case 'confirm':
    case 'check':
    case 'draft':
      return 1;
    case 'running':
      return 2;
    case 'paused':
    case 'interrupted':
      return 3;
    default:
      return 4;
  }
}
export function matches(row: Flow, filter: Filter) {
  switch (filter) {
    case 'ongoing':
      return row.reason !== 'delivered';
    case 'todo':
      return priority(row.reason) < 2;
    case 'running':
      return row.reason === 'running' || !!row.parallel;
    case 'paused':
      return row.reason === 'interrupted' || row.reason === 'paused';
    case 'delivered':
      return row.reason === 'delivered';
  }
}
export function nextTodo(rows: Flow[], current: string) {
  const position = rows.findIndex((row) => row.id === current);
  return [...rows.slice(position + 1), ...rows.slice(0, Math.max(0, position))].find((row) =>
    matches(row, 'todo'),
  );
}

export const workspaceKey = (w: Workspace) => JSON.stringify([w.id, w.path]);
function flow(target: Destination, reason: Reason, summary?: Summary): Flow {
  const { workspace, project, directory, path } = target;
  const name = path.replace(/-?需求文档\.md$/u, '') || directory.split('/').pop() || directory;
  const tabId = tabKey(workspace, project, directory);
  return {
    ...target,
    name,
    tabId,
    id: JSON.stringify([tabId, path]),
    reason,
    summary,
    dirty: false,
  };
}
function transient(task: WorkspaceTask): Reason | undefined {
  switch (task.phase) {
    case 'running':
    case 'queued':
    case 'active':
      return 'running';
    case 'failed':
      return 'failed';
    case 'review':
      return 'candidate';
    case 'stopped':
      return 'interrupted';
    case 'done':
      return task.attention ? 'check' : undefined;
  }
}
export function currentFlow(rows: Flow[], tabs: WorkTabs) {
  const paths = rows.filter((row) => row.tabId === tabs.current);
  const active = tabs.active?.requirementPath;
  return (
    (active ? paths.find((row) => row.path === active) : paths.length === 1 ? paths[0] : undefined)
      ?.id ?? ''
  );
}
function needsDecision(reason: Reason) {
  return (
    priority(reason) === 0 ||
    ['candidate', 'pending', 'review', 'confirm', 'check'].includes(reason)
  );
}
export function aggregate(
  workspaces: Workspace[],
  data: Map<string, PageData | null>,
  tabs: WorkTabs,
  tasks: readonly WorkspaceTask[],
) {
  const byId = new Map<string, Flow>();
  for (const workspace of workspaces) {
    const page = data.get(workspaceKey(workspace));
    if (!page) continue;
    for (const summary of page.rows) {
      const { directory, path, stage, reason } = summary;
      const row = flow(
        { workspace, directory, path, stage, project: page.project },
        reason,
        summary,
      );
      const old = byId.get(row.id);
      if (
        !old ||
        priority(row.reason) < priority(old.reason) ||
        (priority(row.reason) === priority(old.reason) &&
          summary.updated > (old.summary?.updated ?? 0))
      )
        byId.set(row.id, row);
    }
  }
  for (const task of tasks) {
    const target = task.destination;
    if (!target) continue;
    if (!workspaces.some((w) => w.id === target.workspace.id && w.path === target.workspace.path))
      continue;
    const page = data.get(workspaceKey(target.workspace));
    if (page === null || (page && target.project !== page.project)) continue;
    const reason = transient(task);
    if (!reason) continue;
    const row = flow(target, reason);
    const old = byId.get(row.id);
    if (old) {
      if (old.summary && target.stage !== 'rules' && reason !== 'running') continue;
      if (needsDecision(old.reason) && priority(old.reason) <= priority(reason)) {
        if (reason === 'running') old.parallel = target.stage;
        continue;
      }
      if (old.reason === 'running' && !needsDecision(reason)) continue;
      if (old.reason === 'running') row.parallel = old.stage;
      if (old.stage === row.stage) row.summary = old.summary;
    }
    byId.set(row.id, row);
  }
  for (const tab of tabs.tabs) {
    const dirty = tabs.dirty(tab);
    for (const row of byId.values()) {
      if (
        row.tabId !== tab.id ||
        !dirty.some((path) => path === row.path || path === designFor(row.path))
      )
        continue;
      row.dirty = true;
      if (
        !needsDecision(row.reason) &&
        row.reason !== 'running' &&
        row.reason !== 'paused' &&
        row.reason !== 'interrupted'
      ) {
        row.reason = 'draft';
        row.stage = 'requirement';
      }
    }
  }
  return [...byId.values()].sort(
    (a, b) =>
      priority(a.reason) - priority(b.reason) ||
      (b.summary?.updated ?? 0) - (a.summary?.updated ?? 0) ||
      a.id.localeCompare(b.id),
  );
}
