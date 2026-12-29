import { needsRuleReview } from '../shared/applicableRules';
import type { TaskRetry } from './retrySource';
import { writingProgressLabels, ruleProgressLabels } from './writingProgress';
import { ruleAnalysisFailed, ruleSummary } from './ruleDiagnostics';
import * as React from 'react';
import { AppError, type Workspace } from '../shared/workspace';
import { workspaceErrors } from '../shared/errors/workspace';
import type { AgentTask } from './AgentTaskTray';
import { errorText, writingFailure } from './errors';
import type { Translate } from './locale';
import { RuleContext, emptyRules } from './ruleRuns';
import { WritingContext, type WritingProps } from './writingDrafts';

const emptyWriting: NonNullable<WritingProps['useWriting']> = (select) => select(new Map());

export interface Destination {
  workspace: Workspace;
  project: string;
  directory: string;
  path: string;
  stage: import('./workTabs').Stage;
}
export type WorkspaceTask = AgentTask & { destination?: Destination };
export interface TaskScope {
  viewingRules?: boolean;
  requirementPath?: string;
  writingPath?: string;
  writingType?: import('../shared/documentNames').WritingType;
  workspaces: readonly Workspace[];
  workspaceId: string;
  projectPath?: string;
  directory: string;
  t: Translate;
  onRetry?: (request: TaskRetry) => void;
  onJump?: (
    workspace: Workspace,
    project: string,
    directory: string,
    sourcePath: string,
    docType?: import('../shared/documentNames').WritingType,
    page?: 'solution' | 'taskPlan' | 'coding' | 'ruleReview',
  ) => void;
}

export interface Location {
  workspaceId: string;
  directory: string;
  path: string;
  projectPath?: string;
  branch?: string;
  docType?: import('../shared/documentNames').WritingType;
}

// Never infer a workspace from a display name or by decoding an opaque draft key.
function describe(props: TaskScope, workspacePath: string, target: Location) {
  const ws = props.workspaces.find((w) => w.id === target.workspaceId && w.path === workspacePath);
  if (!ws) return;
  const name = props.workspaces.some((w) => w.id !== ws.id && w.title === ws.title)
    ? ws.path
    : ws.title;
  const project = target.projectPath;
  return {
    workspace: ws,
    group: JSON.stringify([ws.id, ws.path, project, target.directory]),
    jump:
      project && props.onJump
        ? () => props.onJump?.(ws, project, target.directory, target.path, target.docType)
        : undefined,
    current:
      ws.id === props.workspaceId &&
      target.directory === props.directory &&
      target.projectPath === props.projectPath,
    title: target.path,
    location:
      [name, target.projectPath, target.directory].filter(Boolean).join(' / ') +
      (target.branch ? ' · ' + target.branch : ''),
  };
}

function useRuleTasks(props: TaskScope) {
  const { t } = props;
  const { rules, useRules = emptyRules } = React.useContext(RuleContext);
  const snapshot = useRules((entries) => entries);
  const tasks: WorkspaceTask[] = [];
  if (!rules) return tasks;
  for (const [key, entry] of snapshot) {
    const scope = describe(props, entry.workspace, {
      ...entry.target,
      projectPath: entry.target.expectedProjectPath,
    });
    if (!scope) continue;
    const common = {
      ...scope,
      destination: {
        workspace: scope.workspace,
        project: entry.target.expectedProjectPath,
        directory: entry.target.directory,
        path: entry.target.path,
        stage: 'rules',
      } as const,
      id: 'rules:' + key,
      feature: t('taskRules'),
    };
    const stop = () => rules.stop(key);
    if (entry.phase === 'running') {
      tasks.push({
        ...common,
        phase: 'running',
        label: t('ruleProgressActive'),
        progress: {
          run: entry.run,
          stop,
          labels: ruleProgressLabels(t),
        },
      });
    } else if (entry.phase === 'queued') {
      tasks.push({
        ...common,
        phase: 'queued',
        label: t('ruleQueued'),
        stop,
        stopLabel: t('ruleStop'),
      });
    } else {
      const analysisFailed = entry.phase === 'done' && ruleAnalysisFailed(entry);
      const retry =
        scope.jump &&
        props.onRetry &&
        (entry.phase === 'failed' || entry.phase === 'stopped' || analysisFailed)
          ? () =>
              props.onRetry?.({
                ...entry.target,
                workspacePath: entry.workspace,
                projectPath: entry.target.expectedProjectPath,
                page: 'rules',
                start: () => {
                  if (!rules.pending(entry.workspace, entry.target))
                    void rules.start(entry.workspace, entry.target, 'parse').catch(() => {
                      /* Failure is retained by RuleRuns. */
                    });
                },
              })
          : undefined;
      const record = {
        ...common,
        retry,
        dismiss: () => rules.dismiss(key, entry),
        atSource:
          entry.phase === 'done' &&
          scope.current &&
          props.viewingRules &&
          (!props.requirementPath || props.requirementPath === entry.target.path),
      };
      if (entry.phase === 'failed') {
        const message =
          entry.error instanceof AppError && entry.error.code === workspaceErrors.fileNotFound
            ? t('ruleNoRequirement')
            : errorText(entry.error, t);
        tasks.push({ ...record, phase: 'failed', label: t('ruleProgressFailed'), message });
      } else if (entry.phase === 'stopped') {
        tasks.push({ ...record, phase: 'stopped', label: t('ruleProgressStopped') });
      } else if (analysisFailed) {
        tasks.push({
          ...record,
          phase: 'failed',
          label: t('ruleProgressFailed'),
          message: ruleSummary(t, entry),
        });
      } else {
        const canReview = !!(entry.difference || entry.review?.model.length);
        tasks.push({
          ...record,
          phase: 'done',
          attention: needsRuleReview(entry),
          review:
            canReview && scope.jump
              ? () =>
                  props.onJump?.(
                    scope.workspace,
                    entry.target.expectedProjectPath,
                    entry.target.directory,
                    entry.target.path,
                    undefined,
                    'ruleReview',
                  )
              : undefined,
          label: t(
            canReview
              ? 'ruleProgressCheck'
              : entry.warning
                ? 'rulesStatus' + entry.warning
                : 'ruleProgressDone',
          ),
          message:
            entry.warning || entry.diagnostics
              ? ruleSummary(t, entry)
              : t('rulesCount', { count: entry.count }),
        });
      }
    }
  }
  return tasks;
}

function useWritingTasks(props: TaskScope) {
  const { t } = props;
  const { writing, useWriting = emptyWriting } = React.useContext(WritingContext);
  const snapshot = useWriting((entries) => entries);
  const tasks: AgentTask[] = [];
  if (!writing) return tasks;
  for (const [key, entry] of [...snapshot].reverse()) {
    if (entry.phase === 'input') continue;
    const scope = describe(props, entry.target.workspacePath, entry.target);
    if (!scope) continue;
    const common = {
      ...scope,
      atSource:
        scope.current &&
        entry.target.docType === props.writingType &&
        (!props.writingPath || props.writingPath === entry.target.path),
      id: 'writing:' + key,
      feature: t('taskWriting'),
    };
    if (entry.phase === 'running') {
      const note = entry.instruction.trim();
      tasks.push({
        ...common,
        phase: 'running',
        label: t('taskWritingActive'),
        progress: {
          run: entry.run,
          stop: () => writing.stop(key),
          labels: writingProgressLabels(t),
          note: note ? { label: t('writingInstruction'), text: note } : undefined,
        },
      });
    } else if (entry.phase === 'review') {
      tasks.push({
        ...common,
        phase: 'review',
        label: t('taskReview'),
        review:
          scope.jump &&
          (() => {
            writing.review(key, entry, 'resume');
            scope.jump?.();
          }),
      });
    } else {
      tasks.push({
        ...common,
        phase: entry.phase,
        label: t(entry.phase === 'failed' ? 'taskWritingFailed' : 'taskWritingStopped'),
        message: entry.phase === 'failed' ? writingFailure(entry.error, t) : undefined,
        dismiss: () => writing.edit(key, entry.instruction),
        retry:
          scope.jump && props.onRetry
            ? () =>
                props.onRetry?.({
                  ...entry.target,
                  page: 'writing',
                  start: (source) => {
                    void writing.start(
                      key,
                      source,
                      {
                        workspaceId: entry.target.workspaceId,
                        docType: entry.target.docType,
                        instruction: entry.instruction,
                        content: source.text,
                      },
                      entry.target,
                    );
                  },
                })
            : undefined,
      });
    }
  }
  return tasks;
}

export function useTaskList(scope: TaskScope) {
  const writing = useWritingTasks(scope);
  const rules = useRuleTasks(scope);
  return [...writing, ...rules];
}
export function taskIndicators(list: readonly AgentTask[], t: Translate) {
  const indicators = new Map<string, { label: string; priority: number }>();
  for (const task of list) {
    const priority =
      task.phase === 'failed'
        ? 3
        : task.phase === 'review' || task.attention
          ? 2
          : task.phase === 'running' || task.phase === 'active' || task.phase === 'queued'
            ? 1
            : 0;
    if (!task.group || priority <= (indicators.get(task.group)?.priority ?? 0)) continue;
    indicators.set(task.group, {
      priority,
      label: t(
        priority === 3 ? 'taskMarkFailed' : priority === 2 ? 'taskMarkReview' : 'taskMarkRunning',
      ),
    });
  }
  return indicators;
}
