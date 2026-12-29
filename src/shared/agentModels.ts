/** Persist identities only. The DSH display labels can change independently. */
import { settingsErrors } from './errors/settings';
import { AppError } from './errors';

export interface AgentModel {
  provider: string;
  model: string;
  reasoningEffort?: string;
}
export interface ModelOption {
  provider: string;
  model: string;
  name: string;
  providerName: string;
  efforts: { id: string; name: string }[];
  defaultEffort?: string;
}
export interface ModelCatalog {
  models: ModelOption[];
  default: AgentModel;
  partial: boolean;
}

function invalid(): never {
  throw new AppError(settingsErrors.invalidConfig);
}
function fields(value: unknown, allowed: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k))
  )
    return invalid();
  return value as Record<string, unknown>;
}
const MAX_FIELD_CHARS = 512;
const MAX_MODELS = 4096;
const MAX_EFFORTS = 64;

function id(v: unknown) {
  if (
    typeof v !== 'string' ||
    !v.trim() ||
    v.length > MAX_FIELD_CHARS ||
    /[\u0000-\u001f\u007f]/.test(v)
  )
    return invalid();
  return v;
}
export function parseAgentModel(value: unknown): AgentModel {
  const v = fields(value, ['provider', 'model', 'reasoningEffort']);
  return {
    provider: id(v.provider),
    model: id(v.model),
    ...(v.reasoningEffort === undefined ? {} : { reasoningEffort: id(v.reasoningEffort) }),
  };
}
export function sameAgentModel(a?: AgentModel, b?: AgentModel) {
  return (
    a?.provider === b?.provider &&
    a?.model === b?.model &&
    a?.reasoningEffort === b?.reasoningEffort
  );
}
export function routeKey(selection?: AgentModel) {
  return selection ? JSON.stringify([selection.provider, selection.model]) : '';
}
export function parseModelCatalog(value: unknown): ModelCatalog {
  const v = fields(value, ['models', 'default', 'partial']);
  if (typeof v.partial !== 'boolean' || !Array.isArray(v.models) || v.models.length > MAX_MODELS)
    return invalid();
  const seen = new Set<string>();
  const models = v.models.map((item) => {
    const m = fields(item, [
      'provider',
      'providerName',
      'model',
      'name',
      'efforts',
      'defaultEffort',
    ]);
    const route = { provider: id(m.provider), model: id(m.model) };
    const key = routeKey(route);
    if (seen.has(key) || !Array.isArray(m.efforts) || m.efforts.length > MAX_EFFORTS)
      return invalid();
    seen.add(key);
    const efforts = m.efforts.map((raw) => {
      const e = fields(raw, ['id', 'name']);
      return { id: id(e.id), name: id(e.name) };
    });
    if (new Set(efforts.map((e) => e.id)).size !== efforts.length) return invalid();
    const defaultEffort = m.defaultEffort === undefined ? undefined : id(m.defaultEffort);
    if (defaultEffort !== undefined && !efforts.some((e) => e.id === defaultEffort))
      return invalid();
    return { ...route, name: id(m.name), providerName: id(m.providerName), efforts, defaultEffort };
  });
  return { models, default: parseAgentModel(v.default), partial: v.partial };
}
export function findModel(catalog: ModelCatalog, selection: AgentModel) {
  return catalog.models.find(
    (item) => item.provider === selection.provider && item.model === selection.model,
  );
}
