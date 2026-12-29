import { agentDiagnostics } from './errors';
const MAX_CATALOG_BYTES = 1024 * 1024;
/** Narrow projection of DSH ModelController.catalog. Never expose provider failures or credentials. */
import { agentErrors } from '../../shared/errors/agent';
import type { Branded } from '@deepseek-ai/dsh-brand';
import { brandString } from '@deepseek-ai/dsh-brand';
import { AppError } from '../../shared/errors';
import {
  findModel,
  parseModelCatalog,
  type AgentModel,
  type ModelCatalog,
} from '../../shared/agentModels';

type Effort = Branded<'ReasoningEffortId'>;
export interface AgentOptions {
  provider: string;
  model: string;
  reasoningEffort: Effort | undefined;
}
export interface ModelScope {
  modelController: {
    catalog(): Promise<{
      default: AgentModel;
      groups: readonly {
        id: string;
        name: string;
        models: readonly {
          id: string;
          name: string;
          reasoning?: { efforts: readonly { id: string; name: string }[]; defaultEffort?: string };
        }[];
      }[];
      failures: readonly unknown[];
    }>;
  };
  effect(setup: () => () => Promise<void>, label: string): unknown;
}

/** Share only in-flight reads. Every later activation checks the live catalog again. */
export class AgentModels {
  private binding?: {
    controller: ModelScope['modelController'];
    pending?: Promise<ModelCatalog>;
  };
  constructor(private readonly config: { subagentModel?: AgentModel }) {}
  attach(scope: ModelScope) {
    const binding: NonNullable<AgentModels['binding']> = { controller: scope.modelController };
    this.binding = binding;
    scope.effect(
      () => async () => {
        if (this.binding === binding) this.binding = undefined;
        await binding.pending?.catch(() => {});
      },
      'dev-doc: model catalog',
    );
  }
  async catalog(signal: AbortSignal) {
    signal.throwIfAborted();
    const binding = this.binding;
    if (!binding) throw new AppError(agentErrors.catalogUnavailable, 503);
    // DSH does not accept a signal here. The scope owns the shared read until it settles.
    const request = (binding.pending ??= this.load(binding.controller).finally(() => {
      binding.pending = undefined;
    }));
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      const catalog = await Promise.race([request, cancelled]);
      signal.throwIfAborted();
      if (binding !== this.binding) throw new AppError(agentErrors.catalogUnavailable, 503);
      return catalog;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
  private async load(source: ModelScope['modelController']) {
    try {
      const data = await source.catalog();
      const models = data.groups.flatMap((group) =>
        group.models.map((model) => ({
          provider: group.id,
          providerName: group.name,
          model: model.id,
          name: model.name,
          efforts: model.reasoning?.efforts.map(({ id, name }) => ({ id, name })) ?? [],
          defaultEffort: model.reasoning?.defaultEffort,
        })),
      );
      const catalog = parseModelCatalog({
        models,
        default: data.default,
        partial: data.failures.length > 0,
      });
      if (Buffer.byteLength(JSON.stringify(catalog)) > MAX_CATALOG_BYTES)
        throw new AppError(agentDiagnostics.catalogLimit);
      return catalog;
    } catch (cause) {
      throw new AppError(agentErrors.catalogUnavailable, 503, { cause });
    }
  }
  async options(signal: AbortSignal, selection = this.config.subagentModel): Promise<AgentOptions> {
    const catalog = await this.catalog(signal);
    const selected = selection ?? catalog.default;
    const route = findModel(catalog, selected);
    const effort = selected.reasoningEffort ?? route?.defaultEffort;
    if (!route || (effort !== undefined && !route.efforts.some((e) => e.id === effort)))
      throw new AppError(agentErrors.modelUnavailable, 409);
    return {
      provider: route.provider,
      model: route.model,
      reasoningEffort: effort === undefined ? undefined : brandString<Effort>(effort),
    };
  }
}
