import { ovErrors, serviceError } from './errors/ov';
import { AppError } from './errors';

export const managementModes = ['managed', 'remote'] as const;
export const modelSources = ['general', 'custom'] as const;
export const modelCheckIds = {
  embedding: 'embedding-model',
  text: 'text-model',
  vision: 'vision-model',
} as const;
export function isManagementMode(value: unknown): value is (typeof managementModes)[number] {
  return managementModes.some((mode) => mode === value);
}
export function isModelSource(value: unknown): value is (typeof modelSources)[number] {
  return modelSources.some((source) => source === value);
}

export const MAX_OV_URL_BYTES = 2048;
export const MAX_OV_FIELD_CHARS = 2048;
const MAX_MODEL_PROVIDER_CHARS = 256;
const MAX_DOCTOR_CHECKS = 16;
const MAX_CHECK_FIELD_CHARS = 128;
export const MODEL_NAME_MAX_BYTES = 512;
export const DEFAULT_OV_PORT = 1933;
export const MAX_OV_PORT = 65535;
export const MAX_EMBEDDING_DIMENSION = 65536;
export const MAX_OV_SECRET_BYTES = 4096;
export const MAX_OV_MODELS = 1024;

export function managedBaseUrl(port: number) {
  return `http://127.0.0.1:${port}`;
}

export interface ModelConfig {
  model: string;
  apiBase: string;
}
export interface ManagementConfig {
  mode: (typeof managementModes)[number];
  pythonPath: string;
  port: number;
  embedding: ModelConfig & { dimension?: number };
  vlm: ModelConfig & { source: (typeof modelSources)[number]; providerId?: string };
}
export interface ManagementSecret extends ManagementConfig {
  embeddingApiKey: string;
  vlmApiKey: string;
}
export interface ManagementDraft extends ManagementConfig {
  embeddingApiKey?: string;
  vlmApiKey?: string;
  clearEmbeddingApiKey?: boolean;
  clearVlmApiKey?: boolean;
}
export interface RuntimeStatus {
  running: boolean;
  starting: boolean;
  version: string | null;
  pythonPath: string;
  rootDir: string;
  error: string | null;
}
export interface DoctorCheck {
  id: string;
  model?: string;
  ok: boolean;
  code?: string;
}
export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}
export interface GeneralModel {
  providerId: string;
  providerName: string;
  model: string;
  visionSupported: boolean | null;
}
export const defaultManagement: ManagementConfig = {
  mode: 'managed',
  pythonPath: 'python',
  port: DEFAULT_OV_PORT,
  embedding: { model: '', apiBase: '' },
  vlm: { source: 'general', model: '', apiBase: '' },
};
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AppError(ovErrors.configInvalid);
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new AppError(ovErrors.configInvalid);
}
function text(value: unknown, max = MAX_OV_FIELD_CHARS): string {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f]/.test(value))
    throw new AppError(ovErrors.configInvalid);
  return value;
}
function boundedText(value: unknown, maxBytes: number): string {
  const name = text(value, maxBytes);
  if (new TextEncoder().encode(name).length > maxBytes) throw new AppError(ovErrors.configInvalid);
  return name;
}
function modelName(value: unknown): string {
  return boundedText(value, MODEL_NAME_MAX_BYTES);
}
function model(input: unknown): ModelConfig {
  const value = object(input);
  const name = modelName(value.model),
    base = boundedText(value.apiBase, MAX_OV_URL_BYTES);
  if (base) {
    let url: URL;
    try {
      url = new URL(base);
    } catch {
      throw new AppError(ovErrors.configInvalid);
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new AppError(ovErrors.configInvalid);
  }
  return { model: name, apiBase: base.replace(/\/+$/, '') };
}
export function parseManagement(input: unknown): ManagementDraft {
  const value = object(input);
  only(value, [
    'mode',
    'pythonPath',
    'port',
    'embedding',
    'vlm',
    'embeddingApiKey',
    'vlmApiKey',
    'clearEmbeddingApiKey',
    'clearVlmApiKey',
  ]);
  const embedding = object(value.embedding),
    vlm = object(value.vlm);
  only(embedding, ['model', 'apiBase', 'dimension']);
  only(vlm, ['source', 'model', 'apiBase', 'providerId']);
  if (
    !isManagementMode(value.mode) ||
    !isModelSource(vlm.source) ||
    !Number.isInteger(value.port) ||
    Number(value.port) < 1 ||
    Number(value.port) > MAX_OV_PORT ||
    (embedding.dimension !== undefined &&
      (!Number.isInteger(embedding.dimension) ||
        Number(embedding.dimension) < 1 ||
        Number(embedding.dimension) > MAX_EMBEDDING_DIMENSION))
  )
    throw new AppError(ovErrors.configInvalid);
  const result: ManagementDraft = {
    mode: value.mode,
    pythonPath: text(value.pythonPath),
    port: Number(value.port),
    embedding: {
      ...model(embedding),
      ...(embedding.dimension === undefined ? {} : { dimension: Number(embedding.dimension) }),
    },
    vlm: {
      ...model(vlm),
      source: vlm.source,
      ...(vlm.providerId === undefined
        ? {}
        : { providerId: text(vlm.providerId, MAX_MODEL_PROVIDER_CHARS) }),
    },
  };
  if (!result.pythonPath) throw new AppError(ovErrors.configInvalid);
  for (const key of ['embeddingApiKey', 'vlmApiKey'] as const) {
    if (value[key] !== undefined) result[key] = boundedText(value[key], MAX_OV_SECRET_BYTES);
  }
  for (const key of ['clearEmbeddingApiKey', 'clearVlmApiKey'] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'boolean') throw new AppError(ovErrors.configInvalid);
      result[key] = value[key];
    }
  }
  return result;
}
/** Empty secret fields retain their value; clearing is always explicit. */
export function mergeManagement(
  input: ManagementDraft,
  previous?: ManagementSecret,
): ManagementSecret {
  const { embeddingApiKey, vlmApiKey, clearEmbeddingApiKey, clearVlmApiKey, ...config } =
    parseManagement(input);
  return {
    ...config,
    embeddingApiKey: clearEmbeddingApiKey
      ? ''
      : embeddingApiKey ||
        (previous?.embedding.apiBase === config.embedding.apiBase ? previous.embeddingApiKey : ''),
    vlmApiKey: clearVlmApiKey
      ? ''
      : vlmApiKey ||
        (previous?.vlm.apiBase === config.vlm.apiBase && previous.vlm.source === config.vlm.source
          ? previous.vlmApiKey
          : ''),
  };
}
export function parseRuntime(input: unknown): RuntimeStatus {
  const value = object(input);
  only(value, ['running', 'starting', 'version', 'pythonPath', 'rootDir', 'error']);
  if (
    typeof value.running !== 'boolean' ||
    typeof value.starting !== 'boolean' ||
    !(value.version === null || typeof value.version === 'string') ||
    !(value.error === null || typeof value.error === 'string')
  )
    throw new AppError(ovErrors.invalidResponse);
  return {
    running: value.running,
    starting: value.starting,
    version: value.version,
    pythonPath: text(value.pythonPath),
    rootDir: text(value.rootDir),
    error: value.error === null ? null : serviceError(value.error),
  };
}
export function parseDoctor(input: unknown): DoctorResult {
  const value = object(input);
  only(value, ['ok', 'checks']);
  if (
    typeof value.ok !== 'boolean' ||
    !Array.isArray(value.checks) ||
    value.checks.length > MAX_DOCTOR_CHECKS
  )
    throw new AppError(ovErrors.invalidResponse);
  return {
    ok: value.ok,
    checks: value.checks.map((input) => {
      const item = object(input);
      only(item, ['id', 'model', 'ok', 'code']);
      if (typeof item.ok !== 'boolean') throw new AppError(ovErrors.invalidResponse);
      return {
        id: text(item.id, MAX_CHECK_FIELD_CHARS),
        ok: item.ok,
        ...(item.model === undefined ? {} : { model: modelName(item.model) }),
        ...(item.code === undefined
          ? {}
          : { code: serviceError(text(item.code, MAX_CHECK_FIELD_CHARS)) }),
      };
    }),
  };
}
export function parseGeneralModels(input: unknown): GeneralModel[] {
  if (!Array.isArray(input) || input.length > MAX_OV_MODELS)
    throw new AppError(ovErrors.invalidResponse);
  return input.map((item) => {
    const value = object(item);
    only(value, ['providerId', 'providerName', 'model', 'visionSupported']);
    if (value.visionSupported !== null && typeof value.visionSupported !== 'boolean')
      throw new AppError(ovErrors.invalidResponse);
    return {
      providerId: text(value.providerId, MAX_MODEL_PROVIDER_CHARS),
      providerName: text(value.providerName, MAX_MODEL_PROVIDER_CHARS),
      model: modelName(value.model),
      visionSupported: value.visionSupported,
    };
  });
}
