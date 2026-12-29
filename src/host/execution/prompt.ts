import type { ApprovedCall, CallExecutor, RunContext } from './runner';
import { AppError } from '../../shared/errors';
import { agentErrors } from '../../shared/errors/agent';
import { transportErrors } from '../../shared/errors/transport';
import type { AgentActivity } from '../../shared/agentRun';
import { renderPrompt, type PromptId, type PromptValues, type Prompts } from '../../shared/prompts';
import type { RegisteredWorkspace } from '../contracts';
import type { PromptSkills } from './skills';

export interface PromptContext {
  access?: import('./access').TaskAccess;
  nativeScope?: ApprovedCall['nativeScope'];
  workspace: RegisteredWorkspace;
  supervisor?: CallExecutor;
  skills: Pick<PromptSkills, 'prepare'>;
  tools?: readonly import('./tools').TaskTool[];
  requireSkill?: boolean;
  skillEnvironment?: string;
  prompts?: Prompts;
  signal: AbortSignal;
  executionMs: number;
  selection?: import('../../shared/agentModels').AgentModel;
  report?: (activity: AgentActivity) => void;
}

/** Resolve templates and workspace skills through the common settings catalog. */
export async function preparePrompt<K extends PromptId>(
  { workspace, skills, prompts, signal, requireSkill }: PromptContext,
  id: K,
  values: PromptValues<K>,
) {
  const task = renderPrompt(id, prompts, values);
  const prepared = await skills.prepare(workspace.path, task, signal, requireSkill);
  return { prepared, requestedSkill: task.skill };
}

/** Expose an upstream status for diagnostics without propagating the provider message. */
export class PromptFailure extends AppError {
  readonly httpStatus?: number;
  constructor(code: string, detail?: string) {
    super(code, 502);
    const match = /^(?:[A-Za-z][\w.-]{0,63} · )?HTTP ([45]\d\d)\b/.exec(detail ?? '');
    if (match) this.httpStatus = Number(match[1]);
  }
}

/** Only trusted Host use cases select a catalog entry and construct its variables. */
export async function runPrompt<K extends PromptId>(
  context: PromptContext,
  id: K,
  label: string,
  values: PromptValues<K>,
  deadlineMs?: number,
  readers?: readonly import('./resources').Reader[],
  onUsage?: (total: number | undefined) => void,
) {
  const { prepared, requestedSkill } = await preparePrompt(context, id, values);
  return executePrompt(context, id, label, prepared, requestedSkill, deadlineMs, readers, onUsage);
}

export async function executePrompt(
  context: Omit<PromptContext, 'skills' | 'prompts'>,
  id: PromptId,
  label: string,
  prepared: Awaited<ReturnType<PromptSkills['prepare']>>,
  requestedSkill: string | null,
  deadlineMs?: number,
  readers?: readonly import('./resources').Reader[],
  onUsage?: (total: number | undefined) => void,
  readSkill?: () => boolean,
) {
  const { workspace, supervisor, signal, report } = context;
  if (!supervisor) throw new AppError(agentErrors.unavailable, 503);
  const { cleanup, outcome, skillConfirmed, detail } = await supervisor.runOnce(
    workspace,
    {
      ...prepared,
      access: context.access,
      skillEnvironment: context.skillEnvironment,
      nativeScope: context.nativeScope,
      selection: context.selection,
      label,
      tools: context.tools ?? [],
      requireSkill:
        context.requireSkill && !readSkill && (!prepared.skillSetup || !!prepared.skill),
      captureErrors: id === 'applicableRules' || id === 'ruleJudgment',
      readers,
      onUsage,
    },
    {
      signal,
      deadlineMs: deadlineMs ?? Date.now() + context.executionMs,
      ...observeModel(report),
    },
  );
  if (cleanup !== 'confirmed') throw new AppError(agentErrors.cleanup, 503);
  switch (outcome.kind) {
    case 'failed':
      throw new PromptFailure(outcome.code, detail);
    case 'cancelled':
      throw new AppError(transportErrors.requestAborted, 499);
    case 'completed': {
      const confirmed =
        prepared.skillSetup && !prepared.skill ? true : (readSkill?.() ?? skillConfirmed);
      if (context.requireSkill && !confirmed) throw new PromptFailure(agentErrors.skillUnavailable);
      return {
        content: outcome.candidate,
        missingSkill: confirmed ? null : requestedSkill,
      };
    }
  }
}

/** Count model activity across all steps in this activation. */
export function observeModel(
  report: PromptContext['report'],
): Pick<RunContext, 'onActivity' | 'onModel'> {
  let output = 0;
  let reasoning = 0;
  let modelPhase: AgentActivity['phase'] | undefined;
  let subagent: AgentActivity['subagent'];
  const publish = (phase: AgentActivity['phase']) =>
    report?.({ phase, output, reasoning, ...(subagent && { subagent }) });
  return {
    onActivity(phase, address) {
      if (phase === 'starting') {
        modelPhase = undefined;
        subagent = undefined;
      }
      if (phase === 'executing') {
        // A fast model may stream before DSH confirms its catalog entry. Keep its latest phase.
        if (modelPhase && !address) return;
        subagent = address;
        return publish(modelPhase ?? 'waiting');
      }
      publish(phase);
    },
    onModel:
      report &&
      ((phase, characters) => {
        modelPhase = phase;
        if (phase === 'generating') output += characters;
        if (phase === 'thinking') reasoning += characters;
        publish(phase);
      }),
  };
}
