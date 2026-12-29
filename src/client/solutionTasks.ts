import { designFor } from '../shared/documentNames';
import type { DocumentDrafts } from './drafts';
import * as React from 'react';
import { AgentProgress, agentRequest } from './agentJobs';
import type { AgentJob } from '../shared/agentJobs';
import type { SolutionTarget } from '../shared/solution';
import type { WorkspaceTask } from './taskModel';
import type { Anchor, Level } from '../shared/codeReview';
import type { TaskScope } from './taskModel';
import { errorText } from './errors';
import type { Translate } from './locale';

export function usePlanningDirty(
  drafts: DocumentDrafts,
  workspace: string,
  { path, workspaceId, expectedProjectPath, directory }: SolutionTarget,
) {
  const docs = React.useSyncExternalStore(drafts.subscribe, drafts.snapshot);
  return [path, designFor(path)].some((file) =>
    docs.entries.has(
      JSON.stringify([workspaceId, workspace, expectedProjectPath, directory, file]),
    ),
  );
}

interface Item {
  job: AgentJob;
  target: SolutionTarget;
  workspace: string;
  error?: string;
  planning?: boolean;
  coding?: boolean;
  review?: 'review' | 'repair';
  offset?: number;
}
export interface Edits {
  text: string;
  answers: string[];
  mode: 'preview' | 'edit';
}
export const SolutionContext = React.createContext<ReturnType<typeof useSolutionTasks> | null>(
  null,
);
export function taskStatus(job: AgentJob, t: Translate, planning = false) {
  if (job.error)
    return (
      t(planning ? 'planFailed' : 'solutionFailed') + ' · ' + t(job.error) + ' (' + job.error + ')'
    );
  if (job.status === 'cancelling') return t('solutionStopping');
  if (job.terminal)
    return t(
      job.status === 'succeeded' ? (planning ? 'planReview' : 'solutionReview') : 'solutionStopped',
    );
  return t(
    job.status === 'queued'
      ? planning
        ? 'planQueued'
        : 'solutionQueued'
      : planning
        ? 'planRunning'
        : 'solutionGenerating',
  );
}
export function reviewStatus(job: AgentJob, t: Translate, repair: boolean) {
  if (job.error)
    return (
      t(repair ? 'crRepairFailure' : 'crFailure') + ' · ' + t(job.error) + ' (' + job.error + ')'
    );
  if (job.terminal)
    return t(job.status === 'succeeded' ? (repair ? 'crRepaired' : 'crReport') : 'solutionStopped');
  if (job.status === 'cancelling') return t('solutionStopping');
  return t(job.status === 'queued' ? 'codingQueued' : repair ? 'crRepairing' : 'crReviewing');
}
export function codingStatus(job: AgentJob, t: Translate, offset = 0) {
  if (job.error) return t('codingFailed') + ' · ' + t(job.error) + ' (' + job.error + ')';
  if (job.terminal) return t(job.status === 'succeeded' ? 'codingSuccess' : 'solutionStopped');
  return (
    t(
      job.status === 'cancelling'
        ? 'solutionStopping'
        : job.status === 'queued'
          ? 'codingQueued'
          : 'codingProgress',
    ) +
    ' · ' +
    (offset + job.accepted) +
    ' / ' +
    (offset + job.total)
  );
}
export function useSolutionTasks(props: TaskScope) {
  const { t } = props;
  const [progress] = React.useState(() => new AgentProgress());
  const [notes] = React.useState(
    () =>
      new Map<
        string,
        {
          writing: boolean;
          selected?: Pick<Anchor, 'side' | 'line' | 'path'>;
          filePath: string;
          task: string;
          level: Level;
          message: string;
          issue: number;
        }
      >(),
  );
  const [selections] = React.useState(() => new Map<string, { ids: string[]; files?: string }>());
  const [edits] = React.useState(() => new Map<string, Edits>());
  const [items, update] = React.useState<Map<string, Item>>(() => new Map());
  const [subscriptions] = React.useState(() => new Map<string, () => void>());
  React.useEffect(
    () => () => {
      progress.close();
      subscriptions.clear();
    },
    [progress, subscriptions],
  );
  const forget = React.useCallback(
    (id: string) => {
      subscriptions.get(id)?.();
      subscriptions.delete(id);
      edits.delete(id);
      update((old) => {
        const next = new Map(old);
        next.delete(id);
        return next;
      });
    },
    [subscriptions, edits],
  );
  React.useEffect(() => {
    // Removing a workspace revokes its observers, never its Worker jobs.
    for (const [id, item] of items) {
      if (
        !props.workspaces.some((w) => w.id === item.target.workspaceId && w.path === item.workspace)
      )
        forget(id);
    }
  }, [props.workspaces, items, forget]);
  const track = React.useCallback(
    (item: Item) => {
      const { job, target } = item;
      const id = job.id;
      const report = (next: Item) =>
        update((old) => {
          const previous = old.get(id);
          if (
            previous &&
            !next.error &&
            (previous.job.revision > next.job.revision ||
              (previous.job.terminal && !next.job.terminal))
          )
            return old;
          return new Map(old).set(
            id,
            previous && next.error ? { ...previous, error: next.error } : next,
          );
        });
      report(item);
      if (job.terminal || subscriptions.has(id)) return;
      subscriptions.set(
        id,
        progress.subscribe(target.workspaceId, id, (event) => {
          if ('error' in event) {
            report({ ...item, error: event.error });
            return;
          }
          report({ ...item, job: event.job });
          if (event.job.terminal) {
            subscriptions.get(id)?.();
            subscriptions.delete(id);
          }
        }),
      );
    },
    [progress, subscriptions],
  );
  const stop = (item: Item) => {
    const { job, target } = item;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    void agentRequest(
      {
        operation: 'cancelAgentJob',
        workspaceId: target.workspaceId,
        id: job.id,
        attempt: job.attempt,
        key: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      },
      controller.signal,
    )
      .catch((error) =>
        update((old) => {
          const current = old.get(job.id);
          return !current || current.job.terminal
            ? old
            : new Map(old).set(job.id, { ...current, error: errorText(error, t) });
        }),
      )
      .finally(() => clearTimeout(timer));
  };
  const tasks: WorkspaceTask[] = [];
  for (const item of items.values()) {
    const { target, workspace, job } = item;
    const ws = props.workspaces.find((w) => w.id === target.workspaceId && w.path === workspace);
    if (!ws) continue;
    const project = target.expectedProjectPath;
    const stage = item.coding || item.review ? 'coding' : item.planning ? 'taskPlan' : 'solution';
    const base = {
      destination: {
        workspace: ws,
        project,
        directory: target.directory,
        path: target.path,
        stage,
      } as const,
      id: 'solution:' + job.id,
      feature: t(
        item.review
          ? item.review === 'repair'
            ? 'crRepairName'
            : 'promptReview'
          : item.coding
            ? 'promptCoding'
            : item.planning
              ? 'planTab'
              : 'writingDesign',
      ),
      title: target.path,
      location: [ws.title, project, target.directory].join(' / '),
      group: JSON.stringify([ws.id, workspace, project, target.directory]),
      current:
        props.workspaceId === ws.id &&
        props.projectPath === project &&
        props.directory === target.directory,
      jump: props.onJump
        ? () => props.onJump?.(ws, project, target.directory, target.path, undefined, stage)
        : undefined,
      label:
        item.error ||
        (item.review
          ? reviewStatus(job, t, item.review === 'repair')
          : item.coding
            ? codingStatus(job, t, item.offset)
            : taskStatus(job, t, item.planning)),
    };
    if (!job.terminal)
      tasks.push({
        ...base,
        phase: job.status === 'queued' ? 'queued' : 'active',
        stop: () => stop(item),
        stopLabel: t(
          item.review
            ? 'crStop'
            : item.coding
              ? 'codingStop'
              : item.planning
                ? 'planStop'
                : 'solutionStop',
        ),
      });
    else if (job.status === 'succeeded')
      tasks.push(
        item.coding || item.review
          ? { ...base, phase: 'done', dismiss: () => forget(job.id) }
          : { ...base, phase: 'review' },
      );
    else
      tasks.push({
        ...base,
        phase: job.error ? 'failed' : 'stopped',
        dismiss: () => forget(job.id),
      });
  }
  return { items, edits, tasks, notes, selections, track, stop, forget };
}
