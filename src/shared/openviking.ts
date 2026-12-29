import { parseRuleCatalog, type RuleCatalog } from './ruleCatalog';
import { ovErrors, serviceError } from './errors/ov';
import { transportErrors } from './errors/transport';
import { DOCUMENT_TEXT_BYTES } from './protocol';
import {
  DEFAULT_OV_PORT,
  MAX_OV_SECRET_BYTES,
  MAX_OV_URL_BYTES,
  managedBaseUrl,
  parseManagement,
  mergeManagement,
  type ManagementConfig,
  type ManagementDraft,
  type ManagementSecret,
} from './openvikingManagement';
/** Public drafts never grant workspace authority. Host alone retains and forwards credentials. */
import { AppError } from './errors';

export const MAX_OV_IDENTITY_BYTES = 120;
const MAX_FIELD_BYTES = 4096;
const MAX_ROOT_BYTES = 1024;
const MAX_REVISION_BYTES = 64;
const RESOURCE_PREFIX = 'viking://resources/';
const authModes = ['identity', 'apiKey'] as const;
const importStates = ['queued', 'running', 'succeeded', 'failed', 'interrupted'] as const;
function isAuthMode(value: unknown): value is (typeof authModes)[number] {
  return authModes.some((mode) => mode === value);
}

export interface OpenVikingConfig {
  management?: ManagementConfig;
  baseUrl: string;
  authMode: (typeof authModes)[number];
  account: string;
  user: string;
  rootUri: string;
}
export interface OpenVikingDraft extends OpenVikingConfig {
  management?: ManagementDraft;
  apiKey?: string;
  clearApiKey?: boolean;
}
export interface OpenVikingSecret extends OpenVikingConfig {
  management?: ManagementSecret;
  apiKey: string;
}
export interface OpenVikingSettings {
  hasEmbeddingApiKey?: boolean;
  hasVlmApiKey?: boolean;
  configured: boolean;
  hasApiKey: boolean;
  revision: string;
  settings: OpenVikingConfig;
}
export interface OpenVikingCheck {
  health: boolean;
  ready: boolean;
  initialized: boolean;
  error: string | null;
}
export interface ImportRecord {
  id: string;
  path: string;
  hash: string;
  state: (typeof importStates)[number];
  phase: string;
  originalUri: string;
  indexedUri: string;
  error: string | null;
  attempt: number;
  updatedAt: number;
}
export interface RemoteFile {
  uri: string;
  exists: boolean;
}
/** The revision belongs to the connection used for this particular file observation. */
export interface ObservedRemoteFile extends RemoteFile {
  revision: string;
}
export interface ImportStatus {
  remote: RemoteFile | null;
  record: ImportRecord | null;
  skipped: boolean;
}
export interface ImportSelection {
  workspaceId: string;
  directory: string;
  path: string;
  expectedProjectPath: string;
}
export const defaultOpenViking: OpenVikingConfig = {
  baseUrl: managedBaseUrl(DEFAULT_OV_PORT),
  authMode: 'identity',
  account: 'java',
  user: 'java-user',
  rootUri: `${RESOURCE_PREFIX}dev-doc`,
};
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AppError(ovErrors.invalidResponse);
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new AppError(transportErrors.invalidInput);
}
function text(value: unknown, max = MAX_FIELD_BYTES): string {
  if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > max)
    throw new AppError(transportErrors.invalidInput);
  return value;
}
export function parseOpenVikingDraft(input: unknown): OpenVikingDraft {
  const value = object(input);
  only(value, [
    'baseUrl',
    'authMode',
    'account',
    'user',
    'rootUri',
    'apiKey',
    'clearApiKey',
    'management',
  ]);
  const baseUrl = text(value.baseUrl, MAX_OV_URL_BYTES);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new AppError(ovErrors.configInvalid);
  }
  const account = text(value.account, MAX_OV_IDENTITY_BYTES),
    user = text(value.user, MAX_OV_IDENTITY_BYTES),
    rootUri = text(value.rootUri, MAX_ROOT_BYTES);
  const segment = (text: string) =>
    text.length <= MAX_OV_IDENTITY_BYTES && /^[A-Za-z0-9._-]+$/.test(text) && !text.includes('..');
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !segment(account) ||
    !segment(user) ||
    !rootUri.startsWith(RESOURCE_PREFIX) ||
    !rootUri.slice(RESOURCE_PREFIX.length).split('/').every(segment) ||
    !isAuthMode(value.authMode)
  )
    throw new AppError(ovErrors.configInvalid);
  if (
    value.apiKey !== undefined &&
    (typeof value.apiKey !== 'string' ||
      new TextEncoder().encode(value.apiKey).length > MAX_OV_SECRET_BYTES ||
      /[\0\r\n]/.test(value.apiKey))
  )
    throw new AppError(ovErrors.configInvalid);
  if (value.clearApiKey !== undefined && typeof value.clearApiKey !== 'boolean')
    throw new AppError(ovErrors.configInvalid);
  const management = value.management === undefined ? undefined : parseManagement(value.management);
  const normalizedUrl =
    management?.mode === 'managed'
      ? managedBaseUrl(management.port)
      : url.toString().replace(/\/$/, '');
  return {
    baseUrl: text(normalizedUrl, MAX_OV_URL_BYTES),
    authMode: management?.mode === 'managed' ? 'identity' : value.authMode,
    account,
    user,
    rootUri,
    ...(management ? { management } : {}),
    ...(typeof value.apiKey === 'string' ? { apiKey: value.apiKey } : {}),
    ...(value.clearApiKey === undefined ? {} : { clearApiKey: value.clearApiKey }),
  };
}
/** Probes and saves may inherit a credential only for the same normalized destination. */
export function mergeOpenViking(
  draft: OpenVikingDraft,
  previous?: OpenVikingSecret,
): OpenVikingSecret {
  const { clearApiKey, apiKey, management, ...settings } = parseOpenVikingDraft(draft);
  const sameTarget =
    previous?.baseUrl === settings.baseUrl &&
    previous.account === settings.account &&
    previous.user === settings.user;
  const key = clearApiKey ? '' : apiKey || (sameTarget ? previous.apiKey : '');
  const retained =
    sameTarget || (management?.mode === 'managed' && previous?.management?.mode === 'managed')
      ? previous?.management
      : undefined;
  if (settings.authMode === 'apiKey' && !key) throw new AppError(ovErrors.configInvalid);
  return {
    ...settings,
    apiKey: key,
    ...(management
      ? { management: mergeManagement(management, retained) }
      : retained
        ? { management: retained }
        : {}),
  };
}
export type OpenVikingCommand =
  | { operation: 'readStandards' }
  | { operation: 'readOpenViking'; purpose?: 'connection' | 'recovery' }
  | { operation: 'runtimeOpenViking' }
  | { operation: 'startOpenViking' }
  | { operation: 'stopOpenViking' }
  | { operation: 'openVikingModels' }
  | { operation: 'doctorOpenViking'; settings: OpenVikingDraft }
  | { operation: 'saveOpenViking'; settings: OpenVikingDraft; expectedRevision: string }
  | { operation: 'testOpenViking'; settings: OpenVikingDraft }
  | ({
      operation: 'removeOpenViking';
      expectedUri: string;
      expectedRevision: string;
    } & ImportSelection)
  | ({ operation: 'openVikingStatus' } & ImportSelection)
  | ({ operation: 'importOpenViking'; expectedText: string } & ImportSelection);
export function parseOpenVikingCommand(value: Record<string, unknown>): OpenVikingCommand | null {
  switch (value.operation) {
    case 'readStandards':
    case 'runtimeOpenViking':
    case 'startOpenViking':
    case 'stopOpenViking':
    case 'openVikingModels':
      only(value, ['operation']);
      return { operation: value.operation };
    case 'readOpenViking':
      only(value, ['operation', 'purpose']);
      if (
        value.purpose !== undefined &&
        value.purpose !== 'connection' &&
        value.purpose !== 'recovery'
      )
        throw new AppError(transportErrors.invalidInput);
      return { operation: value.operation, purpose: value.purpose };
    case 'saveOpenViking':
      only(value, ['operation', 'settings', 'expectedRevision']);
      return {
        operation: value.operation,
        settings: parseOpenVikingDraft(value.settings),
        expectedRevision: text(value.expectedRevision),
      };
    case 'doctorOpenViking':
    case 'testOpenViking':
      only(value, ['operation', 'settings']);
      return { operation: value.operation, settings: parseOpenVikingDraft(value.settings) };
    case 'openVikingStatus':
    case 'removeOpenViking':
    case 'importOpenViking': {
      only(value, [
        'operation',
        'workspaceId',
        'directory',
        'path',
        'expectedProjectPath',
        ...(value.operation === 'importOpenViking' ? ['expectedText'] : []),
        ...(value.operation === 'removeOpenViking' ? ['expectedUri', 'expectedRevision'] : []),
      ]);
      const selected = {
        workspaceId: text(value.workspaceId),
        directory: text(value.directory),
        path: text(value.path),
        expectedProjectPath: text(value.expectedProjectPath),
      };
      if (value.operation === 'removeOpenViking')
        return {
          operation: value.operation,
          ...selected,
          expectedUri: text(value.expectedUri),
          expectedRevision: text(value.expectedRevision, MAX_REVISION_BYTES),
        };
      if (value.operation === 'openVikingStatus')
        return { operation: value.operation, ...selected };
      if (
        typeof value.expectedText !== 'string' ||
        new TextEncoder().encode(value.expectedText).length > DOCUMENT_TEXT_BYTES
      )
        throw new AppError(transportErrors.invalidInput);
      return { operation: value.operation, ...selected, expectedText: value.expectedText };
    }
    default:
      return null;
  }
}
export interface StandardsSnapshot {
  locations?: Record<string, string[]>;
  catalog?: RuleCatalog;
  revision: string;
  files: { path: string; text: string }[];
}

/** Only logical Markdown paths and complete text can cross the owner API. */
export function parseStandards(input: unknown): StandardsSnapshot {
  const data = object(input);
  only(data, ['revision', 'files', 'catalog', 'locations']);
  const locations: Record<string, string[]> = {};
  if (data.locations !== undefined) {
    const seen = new Set<string>();
    for (const [path, parts] of Object.entries(object(data.locations))) {
      const prefix = 'viking://resources/development-standards/current/';
      const safe = (value: string) =>
        !/[\\:?#%\x00-\x1f\x7f]/.test(value) &&
        value.split('/').every((s) => s && !s.startsWith('.') && s.trim() === s);
      if (!safe(path) || !path.endsWith('.md') || !Array.isArray(parts) || !parts.length)
        throw new AppError(ovErrors.invalidResponse);
      locations[path] = parts.map((uri: unknown) => {
        if (
          typeof uri !== 'string' ||
          !uri.startsWith(prefix) ||
          !safe(uri.slice(prefix.length)) ||
          seen.has(uri) ||
          !(uri === prefix + path || uri.startsWith(prefix + path.slice(0, -3) + '/'))
        )
          throw new AppError(ovErrors.invalidResponse);
        seen.add(uri);
        return uri;
      });
    }
  }
  const mapped = data.locations === undefined ? {} : { locations };
  if (
    typeof data.revision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(data.revision) ||
    !Array.isArray(data.files) ||
    !data.files.length ||
    data.files.length > 1024
  ) {
    throw new AppError(ovErrors.invalidResponse);
  }
  const seen = new Set<string>();
  const files = data.files.map((raw: unknown) => {
    const file = object(raw);
    only(file, ['path', 'text']);
    const path = text(file.path);
    const body = text(file.text, DOCUMENT_TEXT_BYTES);
    if (
      !path.endsWith('.md') ||
      /[\\:?#%\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some((part) => !part || part.startsWith('.') || part.trim() !== part) ||
      !body.trim() ||
      seen.has(path)
    )
      throw new AppError(ovErrors.invalidResponse);
    seen.add(path);
    return { path, text: body };
  });
  if (data.catalog === undefined) return { revision: data.revision, files, ...mapped };
  const catalog = object(data.catalog);
  only(catalog, ['known', 'active', 'invalid', 'complete', 'deferred']);
  return { revision: data.revision, files, ...mapped, catalog: parseRuleCatalog(catalog) };
}

/** Reject credential-bearing responses before they can enter Client state. */
export function parseOpenVikingSettings(input: unknown): OpenVikingSettings {
  const value = object(input);
  only(value, [
    'configured',
    'hasApiKey',
    'revision',
    'settings',
    'hasEmbeddingApiKey',
    'hasVlmApiKey',
  ]);
  if (typeof value.configured !== 'boolean' || typeof value.hasApiKey !== 'boolean')
    throw new AppError(ovErrors.invalidResponse);
  const settings = object(value.settings);
  only(settings, ['baseUrl', 'authMode', 'account', 'user', 'rootUri', 'management']);
  if (settings.management !== undefined) {
    const management = object(settings.management);
    only(management, ['mode', 'pythonPath', 'port', 'embedding', 'vlm']);
  }
  for (const key of ['hasEmbeddingApiKey', 'hasVlmApiKey']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean')
      throw new AppError(ovErrors.invalidResponse);
  }
  return {
    ...(typeof value.hasEmbeddingApiKey === 'boolean'
      ? { hasEmbeddingApiKey: value.hasEmbeddingApiKey }
      : {}),
    ...(typeof value.hasVlmApiKey === 'boolean' ? { hasVlmApiKey: value.hasVlmApiKey } : {}),
    configured: value.configured,
    hasApiKey: value.hasApiKey,
    revision: text(value.revision),
    settings: parseOpenVikingDraft(settings),
  };
}
export function parseOpenVikingCheck(input: unknown): OpenVikingCheck {
  const value = object(input);
  only(value, ['health', 'ready', 'initialized', 'error']);
  if (
    typeof value.health !== 'boolean' ||
    typeof value.ready !== 'boolean' ||
    typeof value.initialized !== 'boolean' ||
    !(value.error === null || typeof value.error === 'string')
  )
    throw new AppError(ovErrors.invalidResponse);
  return {
    health: value.health,
    ready: value.ready,
    initialized: value.initialized,
    error: value.error === null ? null : serviceError(value.error),
  };
}
/** The Host stamps status reads with its own revision, outside the Worker wire format. */
export function parseImportSnapshot(input: unknown): ImportStatus & { remote: ObservedRemoteFile } {
  const { revision, ...status } = object(input);
  const parsed = parseImportStatus(status);
  if (!parsed.remote) throw new AppError(ovErrors.invalidResponse);
  return { ...parsed, remote: { ...parsed.remote, revision: text(revision, MAX_REVISION_BYTES) } };
}
export function parseImportStatus(input: unknown): ImportStatus {
  const value = object(input);
  only(value, ['record', 'skipped', 'remote']);
  let remote: RemoteFile | null = null;
  if (value.remote !== null) {
    const file = object(value.remote);
    only(file, ['uri', 'exists']);
    if (typeof file.exists !== 'boolean') throw new AppError(ovErrors.invalidResponse);
    remote = { uri: text(file.uri), exists: file.exists };
  }
  if (typeof value.skipped !== 'boolean') throw new AppError(ovErrors.invalidResponse);
  if (value.record === null) return { record: null, skipped: value.skipped, remote };
  const row = object(value.record);
  only(row, [
    'id',
    'path',
    'hash',
    'state',
    'phase',
    'originalUri',
    'indexedUri',
    'error',
    'attempt',
    'updatedAt',
  ]);
  if (
    !(row.error === null || typeof row.error === 'string') ||
    typeof row.attempt !== 'number' ||
    !Number.isSafeInteger(row.attempt) ||
    row.attempt < 1 ||
    typeof row.updatedAt !== 'number' ||
    !Number.isSafeInteger(row.updatedAt) ||
    typeof row.hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.hash)
  )
    throw new AppError(ovErrors.invalidResponse);
  const state = importStates.find((candidate) => candidate === row.state);
  if (!state) throw new AppError(ovErrors.invalidResponse);
  return {
    record: {
      id: text(row.id),
      path: text(row.path),
      hash: row.hash,
      state,
      phase: text(row.phase),
      originalUri: text(row.originalUri),
      indexedUri: text(row.indexedUri),
      error: row.error === null ? null : serviceError(row.error),
      attempt: row.attempt,
      updatedAt: row.updatedAt,
    },
    remote,
    skipped: value.skipped,
  };
}
