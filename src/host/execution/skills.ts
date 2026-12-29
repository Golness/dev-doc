/** Host-owned discovery and preparation. Only the selected adapter delivers instructions. */
import { type SkillSummary, registerBuiltins, type RegisterProvider } from '../skills/directory';
import type { SkillManager } from '../skills/manager';
import type { RegisteredWorkspace } from '../contracts';
import { randomUUID } from 'node:crypto';
import { AppError } from '../../shared/errors';
import { agentErrors } from '../../shared/errors/agent';
import { validSkill, parseSkills, MAX_SKILL_BYTES } from '../../shared/prompts';

export type { SkillSummary } from '../skills/directory';
interface Lookup {
  cwd: string;
  signal: AbortSignal;
}
export interface SkillScope {
  skills: {
    registerProvider?: RegisterProvider;
    list(options: Lookup): Promise<readonly SkillSummary[]>;
    get(name: string, options: Lookup): Promise<(SkillSummary & { content: string }) | undefined>;
  };
  effect(setup: () => () => Promise<void>, label: string): unknown;
}

export function skillMessage(name: string, content: string) {
  return {
    id: randomUUID(),
    role: 'user' as const,
    source: { kind: 'skill-invocation' as const, name, form: 'instructions' as const },
    content: [{ type: 'text' as const, text: 'Skill: ' + name + '\n\n' + content }],
  };
}
export type SkillMessage = ReturnType<typeof skillMessage>;

export class PromptSkills {
  private management?: { manager: SkillManager; workspace: (cwd: string) => RegisteredWorkspace };
  manage(manager: SkillManager, workspace: (cwd: string) => RegisteredWorkspace) {
    this.management = { manager, workspace };
  }
  async candidates(cwd: string, signal: AbortSignal) {
    if (!this.binding) return [];
    const items = await this.read(signal, (service, active) =>
      service.list({ cwd, signal: active }),
    );
    return items.filter((s) => s.invocation.userInvocable && validSkill(s.name));
  }
  private binding?: {
    service: SkillScope['skills'];
    owner: AbortController;
    pending: Set<Promise<unknown>>;
  };
  attach(scope: SkillScope) {
    const binding = {
      service: scope.skills,
      owner: new AbortController(),
      pending: new Set<Promise<unknown>>(),
    };
    const dispose =
      scope.skills.registerProvider &&
      registerBuiltins(
        scope.skills.registerProvider.bind(scope.skills),
        binding.owner.signal,
        binding.pending,
      );
    this.binding = binding;
    scope.effect(
      () => async () => {
        if (this.binding === binding) this.binding = undefined;
        binding.owner.abort();
        dispose?.();
        await Promise.allSettled(binding.pending);
      },
      'dev-doc: prompt skills',
    );
  }
  private async read<T>(
    signal: AbortSignal,
    load: (service: SkillScope['skills'], signal: AbortSignal) => Promise<T>,
  ) {
    const binding = this.binding;
    if (!binding) throw new AppError(agentErrors.skillCatalog, 503);
    const active = AbortSignal.any([signal, binding.owner.signal]);
    active.throwIfAborted();
    const work = Promise.resolve().then(() => load(binding.service, active));
    binding.pending.add(work);
    try {
      const result = await work;
      active.throwIfAborted();
      if (this.binding !== binding) throw new AppError(agentErrors.skillCatalog, 503);
      return result;
    } catch (cause) {
      signal.throwIfAborted();
      throw new AppError(agentErrors.skillCatalog, 503, { cause });
    } finally {
      binding.pending.delete(work);
    }
  }
  async list(cwd: string, signal: AbortSignal) {
    if (this.management) {
      const { manager, workspace } = this.management;
      const items = await manager.list(workspace(cwd), signal);
      return parseSkills(items.filter((x) => x.healthy).map((x) => x.name));
    }
    const items = await this.read(signal, (service, active) =>
      service.list({ cwd, signal: active }),
    );
    return parseSkills(
      items
        .filter((s) => s.invocation.userInvocable === true && validSkill(s.name))
        .map((s) => s.name),
    );
  }
  /** Pin the selected directory or unmanaged provider for the duration of this call. */
  async locate(cwd: string, name: string, signal: AbortSignal) {
    if (this.management) {
      const { manager, workspace } = this.management;
      const found = await manager.resolve(workspace(cwd), name, signal);
      if (found) {
        const { dir, setup } = found;
        return {
          provider: dir.source,
          path: dir.path,
          resourceBase: { kind: 'directory' as const, path: dir.root },
          setup,
          load: async (active: AbortSignal) => {
            active.throwIfAborted();
            return dir.content;
          },
        };
      }
      return undefined;
    }
    const items = await this.read(signal, (service, active) =>
      service.list({ cwd, signal: active }),
    ).catch((cause: unknown) => {
      signal.throwIfAborted();
      if (cause instanceof AppError && cause.code === agentErrors.skillCatalog) return [];
      throw cause;
    });
    const item = items.find((s) => s.name === name && s.invocation.userInvocable === true);
    if (!item || !validSkill(name)) return;
    const { provider, path, resourceBase } = item;
    const location = { provider, path, resourceBase: structuredClone(resourceBase) };
    const owner = this.binding;
    const read = async (active: AbortSignal) => {
      if (!owner || owner !== this.binding) throw new AppError(agentErrors.skillUnavailable, 409);
      return this.definition(cwd, name, active);
    };
    return {
      ...location,
      async load(active: AbortSignal) {
        const skill = await read(active);
        if (
          !owner ||
          owner.owner.signal.aborted ||
          skill.provider !== provider ||
          skill.path !== path ||
          JSON.stringify(skill.resourceBase) !== JSON.stringify(location.resourceBase)
        )
          throw new AppError(agentErrors.skillUnavailable, 409);
        return skill.content;
      },
    };
  }
  async preview(cwd: string, name: string, signal: AbortSignal) {
    if (this.management) {
      const location = await this.locate(cwd, name, signal);
      if (!location) throw new AppError(agentErrors.skillUnavailable, 409);
      return { content: await location.load(signal) };
    }
    const { content } = await this.definition(cwd, name, signal);
    return { content };
  }
  private async definition(cwd: string, name: string, signal: AbortSignal) {
    const skill = await this.read(signal, (service, active) =>
      service.get(name, { cwd, signal: active }),
    );
    if (
      !skill ||
      skill.name !== name ||
      skill.invocation.userInvocable !== true ||
      typeof skill.content !== 'string' ||
      !skill.content.trim() ||
      Buffer.byteLength(skill.content) > MAX_SKILL_BYTES
    ) {
      throw new AppError(agentErrors.skillUnavailable, 409);
    }
    return skill;
  }
  /** A binding requests native instructions but never grants a tool or changes the output contract. */
  async prepare(
    cwd: string,
    task: { prompt: string; skill: string | null },
    signal: AbortSignal,
    required = false,
  ): Promise<{
    prompt: string;
    skill?: SkillMessage;
    skillSetup?: import('../skills/task').Setup;
  }> {
    const { prompt, skill } = task;
    const location = skill && this.management ? await this.locate(cwd, skill, signal) : undefined;
    const injection =
      skill && location
        ? skillMessage(
            skill,
            'Skill entry: ' + JSON.stringify(location.path) + '\n' + (await location.load(signal)),
          )
        : skill
          ? await this.resolve(cwd, skill, signal)
          : undefined;
    signal.throwIfAborted();
    if (!injection) return { prompt };
    return {
      skill: injection,
      ...(location?.setup && { skillSetup: location.setup }),
      prompt: `Bound skill: ${skill}
Apply the bound skill to English instructions and intermediate text. Keep the requested or original language for the deliverable.
Preserve facts, conditions, uncertainty, code and paths. The task controls tools and output format.
${required ? 'This task requires the bound skill.' : 'If this optional skill cannot be loaded, continue with the task below.'}

${prompt}`,
    };
  }
  private async resolve(cwd: string, name: string, signal: AbortSignal) {
    try {
      const { content } = await this.preview(cwd, name, signal);
      return skillMessage(name, content);
    } catch (cause) {
      signal.throwIfAborted();
      if (
        cause instanceof AppError &&
        (cause.code === agentErrors.skillCatalog || cause.code === agentErrors.skillUnavailable)
      )
        return undefined;
      throw cause;
    }
  }
}
