import { agentErrors, runErrors } from '../../shared/errors/agent';
import {
  promptCatalog,
  renderTemplate,
  resolvePromptExecution,
  resolvePromptSkill,
  type PromptId,
  type PromptValues,
} from '../../shared/prompts';
import type { HostConfig } from '../../shared/settings';
import type { DelegationProvider } from '../../shared/delegation';
import { allowsFields } from '../delegation/policy';
import { PromptFailure, executePrompt, type PromptContext } from './prompt';
import { bindSkill, type SkillResourceReader } from './skillResources';
import { skillMessage, type PromptSkills } from './skills';
import type { documents, Reader } from './resources';
import { bindReferences, type PromptInputs } from './promptReferences';
import type { ApprovedCall, CallExecutor } from './runner';
import type { Delegations } from '../delegation/delegations';

/** Optional Host limits on the resources that a trusted caller supplies for this task. */
export type PromptPermissions = {
  readonly [K in PromptId]?: {
    readonly providers?: readonly DelegationProvider[];
    readonly fields?: readonly (keyof PromptValues<K> & string)[];
    readonly readers?: readonly string[];
    readonly tools?: readonly string[];
    readonly skills?: readonly string[];
    readonly readSkillResource?: SkillResourceReader;
    /** Deliver the pinned definition through DSH's native skill-invocation event. */
    readonly nativeSkill?: boolean;
  };
};

export interface PromptRequest extends Omit<PromptContext, 'supervisor' | 'skills' | 'prompts'> {
  label: string;
  documents?: ReturnType<typeof documents>;
  /** Only an explicit snapshot can prove a document read. Native reads have no Host receipt. */
  requireDocumentRead?: boolean;
  /** Include the index in the list for callers requiring one complete read receipt. */
  includeIndex?: boolean;
  deadlineMs?: number;
  readers?: readonly Reader[];
  onUsage?: ApprovedCall['onUsage'];
}

/** Opt-in facade. Existing callers of runPrompt do not consult saved routes. */
export class PromptExecutor {
  constructor(
    private readonly runtime: CallExecutor & {
      delegations: Pick<Delegations, 'supports' | 'scoped' | 'runOnce'>;
    },
    private readonly skills: Pick<PromptSkills, 'locate'>,
    private readonly config: Pick<HostConfig, 'prompts' | 'promptExecutions'>,
    private readonly permissions: PromptPermissions = {},
  ) {}

  async run<K extends PromptId>(id: K, inputs: PromptInputs<K>, request: PromptRequest) {
    const { prompts, promptExecutions } = this.config;
    const {
      label,
      deadlineMs,
      documents,
      requireDocumentRead = false,
      includeIndex,
      readers: extra = [],
      onUsage,
      ...context
    } = request;
    context.signal.throwIfAborted();
    const setting = prompts?.[id];
    const template = setting?.template.trim() || promptCatalog[id].template;
    const paths = documents?.paths();
    if (requireDocumentRead && !paths?.length) throw new PromptFailure(runErrors.policyDenied);
    const values = bindReferences(id, inputs, paths, template, includeIndex);
    const readers = documents ? [documents.reader, ...extra] : [...extra];
    const route = resolvePromptExecution(id, promptExecutions);
    const policy = this.permissions[id];
    const access = context.access && structuredClone(context.access);
    const skill = access?.skills === false ? null : resolvePromptSkill(id, setting);
    const location =
      skill && (await this.skills.locate(context.workspace.path, skill, context.signal));
    const managed = location && location.setup;
    const external = !!managed && route.mode === 'delegation';
    if (!location && context.requireSkill) throw new PromptFailure(agentErrors.skillUnavailable);
    if (
      (policy?.nativeSkill || context.nativeScope) &&
      ((route.mode !== 'subagent' && !external) ||
        !skill ||
        !location ||
        !context.requireSkill ||
        !context.nativeScope ||
        !policy?.nativeSkill ||
        access?.nativeTools !== true)
    )
      throw new PromptFailure(runErrors.policyDenied);
    const native =
      !external && (policy?.nativeSkill || managed) && location && skill
        ? skillMessage(
            skill,
            'Skill entry: ' +
              JSON.stringify(location.path) +
              '\n' +
              (await location.load(context.signal)),
          )
        : undefined;
    const primary = readers.findIndex((reader) => reader.name === 'devdoc_read');
    if (location && primary >= 0 && readers[primary].field !== 'paths')
      throw new PromptFailure(runErrors.policyDenied);
    const bound =
      !managed && !native && skill && location
        ? bindSkill(
            readers[primary],
            skill,
            location,
            access?.sharedSkillPaths !== false &&
              access?.nativeTools !== false &&
              access?.reads !== false,
            !!context.requireSkill,
            policy?.readSkillResource,
          )
        : undefined;
    if (bound) {
      if (primary < 0) readers.unshift(bound.reader);
      else readers[primary] = bound.reader;
    }
    const readerNames = readers.map((reader) => reader.name);
    const toolNames = (context.tools ?? []).map((tool) => tool.name);
    if (
      new Set(readerNames).size !== readerNames.length ||
      (skill && policy?.skills && !policy.skills.includes(skill)) ||
      (policy?.readers && readerNames.some((name) => !policy.readers?.includes(name))) ||
      (policy?.tools && toolNames.some((name) => !policy.tools?.includes(name))) ||
      !allowsFields(template, policy?.fields ?? Object.keys(values), values)
    )
      throw new PromptFailure(runErrors.policyDenied);
    let executor: CallExecutor = this.runtime;
    if (route.mode === 'delegation') {
      const { delegations } = this.runtime;
      const scoped = delegations.supports(route.provider, [
        'text',
        'workspaceCwd',
        'toolGuard',
        ...(readers.length ? ['readers' as const] : []),
        ...(toolNames.length ? ['tools' as const] : []),
      ]);
      if (external && !scoped) throw new PromptFailure(runErrors.policyDenied);
      if (
        (policy?.providers && !policy.providers.includes(route.provider)) ||
        (!scoped &&
          (readers.length ||
            toolNames.length ||
            access?.denyTools?.length ||
            Object.values(access ?? {}).includes(false) ||
            !delegations.supports(route.provider, ['text', 'workspaceCwd'])))
      )
        throw new PromptFailure(runErrors.policyDenied);
      executor = scoped
        ? delegations.scoped(route.provider, {
            readers: readerNames,
            tools: toolNames,
            skill: skill ?? undefined,
          })
        : {
            runOnce: (workspace, { label, prompt, captureErrors }, ctx) =>
              delegations.runOnce(
                workspace,
                { provider: route.provider, label, prompt, captureErrors },
                ctx,
              ),
          };
    }
    const prompt = renderTemplate(template, values);
    if (documents && !documents.claim()) throw new PromptFailure(runErrors.policyDenied);
    const reply = await executePrompt(
      {
        ...context,
        access: external
          ? {
              ...access,
              edits: false,
              multiAgent: false,
            }
          : access,
        supervisor: executor,
      },
      id,
      label,
      {
        prompt: bound ? bound.hint + '\n\n' + prompt : prompt,
        ...(native && { skill: native }),
        ...(managed && { skillSetup: managed }),
      },
      skill,
      deadlineMs,
      readers,
      onUsage,
      bound?.loaded,
    );
    if (requireDocumentRead && !documents?.complete())
      throw new PromptFailure(runErrors.invalidOutput);
    return reply;
  }
}
