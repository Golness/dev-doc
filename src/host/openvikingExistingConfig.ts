import { ovErrors } from '../shared/errors/ov';
import { settingsErrors } from '../shared/errors/settings';
import { lstat, open, realpath, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { defaults } from '../shared/defaults';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { AppError } from '../shared/errors';
import {
  isModelSource,
  managedBaseUrl,
  defaultManagement,
  type ManagementSecret,
} from '../shared/openvikingManagement';
import { defaultOpenViking, mergeOpenViking, type OpenVikingSecret } from '../shared/openviking';

const LEGACY_EMBEDDING_DIMENSION = 2048;
const MAX_CONFIG_BYTES = 256 * 1024;
type JsonObject = Record<string, unknown>;
const invalid = () => new AppError(ovErrors.existingConfigInvalid, 500);
function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as JsonObject;
}
function optionalObject(value: unknown): JsonObject {
  return value === undefined ? {} : object(value);
}
function text(value: unknown, fallback = ''): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw invalid();
  return value;
}
function number(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') throw invalid();
  return value;
}
function secret(value: unknown): string {
  const key = text(value);
  // Runtime files use environment references, never reusable credentials.
  return /\$\{[^}]+\}/.test(key) ? '' : key;
}
function absent(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Read fixed deployment files, rejecting links and counting the bytes actually consumed. */
async function readJson(
  path: string,
  root: string,
  signal: AbortSignal,
): Promise<JsonObject | undefined> {
  signal.throwIfAborted();
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new AppError(ovErrors.existingConfigPathInvalid, 500);
    const trustedRoot = await realpath(root);
    if (!samePath(await realpath(path), resolve(trustedRoot, relative(root, path))))
      throw new AppError(ovErrors.existingConfigPathInvalid, 500);
    const file = await open(path, 'r');
    try {
      const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
      let total = 0;
      while (total < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total > MAX_CONFIG_BYTES) throw new AppError(ovErrors.existingConfigTooLarge, 500);
      signal.throwIfAborted();
      try {
        return object(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total))),
        );
      } catch {
        throw invalid();
      }
    } finally {
      await file.close();
    }
  } catch (cause) {
    if (signal.aborted) throw cause;
    if (absent(cause)) return undefined;
    if (cause instanceof AppError) throw cause;
    throw new AppError(ovErrors.existingConfigUnreadable, 500);
  }
}

function reusableVlm(model: string): boolean {
  return !/^(?:req-hub-general|devdoc-general(?:-.+)?)$/.test(model);
}

/** Import connection metadata; the existing process and its storage remain externally owned. */
function parseExisting(document: JsonObject, route: JsonObject = {}): OpenVikingSecret {
  try {
    const server = optionalObject(document.server);
    const embedding = optionalObject(document.embedding);
    const dense = optionalObject(embedding.dense);
    const vlm = optionalObject(document.vlm);
    if (vlm.source !== undefined && !isModelSource(text(vlm.source))) throw invalid();
    for (const provider of [dense.provider, vlm.provider]) {
      if (provider !== undefined && provider !== 'openai') throw invalid();
    }
    const model = text(vlm.model);
    const alias = model === modelRef || !reusableVlm(model);
    const general =
      vlm.source === 'general' || alias || (!model && !vlm.api_base && vlm.source !== 'custom');
    const port = number(server.port, defaultManagement.port);
    const management: ManagementSecret = {
      ...defaultManagement,
      mode: 'remote',
      embedding: {
        model: text(dense.model),
        apiBase: text(dense.api_base),
        ...(dense.dimension === undefined ? {} : { dimension: number(dense.dimension, 0) }),
      },
      vlm: general
        ? {
            source: 'general',
            model: alias ? text(route.selectedModel ?? undefined) : model,
            apiBase: '',
            ...(route.selectedProvider ? { providerId: text(route.selectedProvider) } : {}),
          }
        : {
            source: 'custom',
            model,
            apiBase: text(vlm.api_base),
          },
      embeddingApiKey: secret(dense.api_key),
      vlmApiKey: general ? '' : secret(vlm.api_key),
    };
    management.port = port;
    return mergeOpenViking({
      ...defaultOpenViking,
      baseUrl: text(document.baseUrl, managedBaseUrl(port)),
      user: text(document.userId, defaultOpenViking.user),
      management,
    });
  } catch {
    throw invalid();
  }
}

type Source = {
  document: JsonObject;
  bindings?: JsonObject;
  managedDocument?: JsonObject;
  settings: OpenVikingSecret;
  local?: { path: string; root: string; owned: boolean };
  revision?: string;
  writable?: boolean;
};
const failure = () => new AppError(ovErrors.configWriteFailed, 502);
const conflict = () => new AppError(settingsErrors.settingsConflict, 409);

const embeddingRef = '${DEVDOC_OV_EMBEDDING_KEY}';
const vlmRef = '${DEVDOC_OV_VLM_KEY}';
const modelRef = '${DEVDOC_OV_MODEL}';
const bindingsPath = (root: string) => join(root, 'dev-doc/openviking/runtime-bindings.json');

// Only the owned deployment can resolve these references. A changed endpoint must
// never inherit a key from a previous model or an unrelated external service.
function resolveBindings(
  document: JsonObject,
  bindings: JsonObject | undefined,
  management: ManagementSecret,
  legacy?: ManagementSecret,
) {
  const dense = optionalObject(optionalObject(document.embedding).dense);
  const vlm = optionalObject(document.vlm);
  function key(name: 'embedding' | 'vlm') {
    const base = management[name].apiBase;
    if (bindings) {
      const entry = optionalObject(bindings[name]);
      return entry.apiBase === base ? text(entry.key) : '';
    }
    if (
      !legacy ||
      legacy.mode !== 'managed' ||
      (legacy[name].apiBase && legacy[name].apiBase !== base)
    )
      return '';
    return name === 'embedding' ? legacy.embeddingApiKey : legacy.vlmApiKey;
  }
  if (dense.api_key === embeddingRef) management.embeddingApiKey = key('embedding');
  if (vlm.api_key === vlmRef && management.vlm.source === 'custom')
    management.vlmApiKey = key('vlm');
}

// Use the same file revision contract as Web Studio. Never follow a redirect with a key.
async function admin(
  connection: OpenVikingSecret,
  signal: AbortSignal,
  adminMs: number,
  patch?: { content: string; revision: string },
) {
  try {
    const response = await fetch(connection.baseUrl + '/api/v1/admin/configuration?source=file', {
      method: patch ? 'PATCH' : 'GET',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(adminMs)]),
      headers: {
        'Content-Type': 'application/json',
        'X-OpenViking-Account': connection.account,
        'X-OpenViking-User': connection.user,
        ...(connection.authMode === 'apiKey' ? { 'X-API-Key': connection.apiKey } : {}),
      },
      body: patch ? JSON.stringify(patch) : undefined,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status === 409) throw conflict();
      if ([401, 403].includes(response.status))
        throw new AppError(ovErrors.configAccessDenied, 403);
      throw patch ? failure() : new AppError(ovErrors.existingConfigUnreadable, 502);
    }
    const reader = response.body.getReader();
    let size = 0;
    const parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_CONFIG_BYTES * 3) {
        await reader.cancel();
        throw invalid();
      }
      parts.push(value);
    }
    const envelope = object(JSON.parse(Buffer.concat(parts).toString('utf8')));
    if (envelope.status !== 'ok') throw invalid();
    return object(envelope.result);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AppError) throw error;
    throw patch ? failure() : new AppError(ovErrors.existingConfigUnreadable, 502);
  }
}

export async function readExistingConfig(
  profileDir: string,
  signal: AbortSignal,
  current?: OpenVikingSecret,
  preferExternal = false,
  inspectConnection = false,
  adminMs = defaults.openVikingHost.adminMs,
): Promise<Source | undefined> {
  const owned = current?.management?.mode === 'managed';
  const own = join(profileDir, 'dev-doc/openviking/ov.conf');
  const explicit = process.env.OPENVIKING_CONFIG_FILE?.trim();
  const home = homedir();
  const candidates = explicit
    ? [resolve(explicit)]
    : [
        ...(!preferExternal && (!current || owned) ? [own] : []),
        join(profileDir, 'req-hub/openviking/ov.conf'),
        ...(samePath(dirname(profileDir), join(home, '.dsh/profiles'))
          ? [join(home, '.openviking/ov.conf')]
          : []),
        ...(preferExternal && (!current || owned) ? [own] : []),
      ];
  for (const path of candidates) {
    const root =
      path === own
        ? profileDir
        : explicit
          ? dirname(path)
          : path.startsWith(profileDir)
            ? profileDir
            : home;
    const document = await readJson(path, root, signal);
    if (!document) {
      if (explicit) throw new AppError(ovErrors.existingConfigUnreadable, 500);
      continue;
    }
    const vlm = optionalObject(document.vlm);
    const bindings =
      path === own ? await readJson(bindingsPath(profileDir), profileDir, signal) : undefined;
    const route =
      vlm.model === 'req-hub-general'
        ? (await readJson(join(profileDir, 'req-hub/config.json'), profileDir, signal))?.ai
        : vlm.model === modelRef
          ? bindings?.general
          : undefined;
    const parsed = parseExisting(document, optionalObject(route));
    const management = parsed.management;
    if (!management) throw invalid();
    if (
      path !== own &&
      current &&
      ![parsed.baseUrl, parsed.baseUrl.replace('127.0.0.1', 'localhost')].includes(current.baseUrl)
    )
      continue;
    if (path === own) {
      management.mode = 'managed';
      management.pythonPath = current?.management?.pythonPath ?? defaultManagement.pythonPath;
      resolveBindings(document, bindings, management, current?.management);
      parsed.management = mergeOpenViking(parsed).management;
    }
    return {
      document,
      bindings,
      ...(path !== own ? { managedDocument: await readJson(own, profileDir, signal) } : {}),
      local: { path, root, owned: path === own },
      settings: {
        ...(current ?? parsed),
        ...(path === own ? { baseUrl: parsed.baseUrl } : {}),
        management: parsed.management,
      },
    };
  }
  if (owned || !current || (!current.management && !inspectConnection)) return;
  const result = await admin(current, signal, adminMs);
  const revision = text(result.revision);
  const content = text(result.content);
  if (!revision || Buffer.byteLength(content) > MAX_CONFIG_BYTES) throw invalid();
  let document: JsonObject;
  try {
    document = object(JSON.parse(content));
  } catch {
    throw invalid();
  }
  const parsed = parseExisting(document);
  if (!current.management && !document.embedding && !document.vlm) return;
  return {
    document,
    managedDocument: await readJson(own, profileDir, signal),
    settings: { ...current, management: parsed.management },
    revision,
    writable: result.writable === true,
  };
}

async function replaceFile(
  local: NonNullable<Source['local']>,
  before: JsonObject | undefined,
  content: string,
  signal: AbortSignal,
) {
  const { root, path } = local;
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await mkdir(dirname(path), { recursive: true });
    if (
      !samePath(
        await realpath(dirname(path)),
        resolve(await realpath(root), relative(root, dirname(path))),
      )
    )
      throw invalid();
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    if (JSON.stringify(await readJson(path, root, signal)) !== JSON.stringify(before))
      throw conflict();
    signal.throwIfAborted();
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    if (error instanceof AppError) throw error;
    throw failure();
  }
}

type Groups = { embedding: boolean; vlm: boolean };

function configured(m: ManagementSecret): Groups {
  // Older connection-only records included the UI's default dimension and source.
  return {
    embedding: !!(
      m.embedding.model ||
      m.embedding.apiBase ||
      (m.embedding.dimension && m.embedding.dimension !== LEGACY_EMBEDDING_DIMENSION)
    ),
    vlm: !!(m.vlm.model || m.vlm.apiBase || m.vlm.providerId),
  };
}

export function missingGroups(project: ManagementSecret, source?: Source): Groups {
  const groups = configured(project);
  const dense = optionalObject(optionalObject(source?.document.embedding).dense);
  const vlm = optionalObject(source?.document.vlm);
  return {
    embedding:
      groups.embedding && !(dense.model || dense.api_base || dense.dimension || dense.api_key),
    vlm: groups.vlm && !(vlm.model || vlm.api_base || vlm.api_key || vlm.source),
  };
}

// The managed process receives these values only via its environment. Keep them
// beside its deployment, outside the project and the public settings snapshot.
async function writeBindings(
  root: string,
  signal: AbortSignal,
  before: JsonObject | undefined,
  document: JsonObject,
  m: ManagementSecret,
) {
  const dense = optionalObject(optionalObject(document.embedding).dense);
  const vlm = optionalObject(document.vlm);
  const bindings: JsonObject = {};
  if (dense.api_key === embeddingRef && m.embeddingApiKey)
    bindings.embedding = { apiBase: m.embedding.apiBase, key: m.embeddingApiKey };
  if (vlm.model === modelRef && m.vlm.source === 'general' && m.vlm.model)
    bindings.general = { selectedModel: m.vlm.model, selectedProvider: m.vlm.providerId };
  if (vlm.api_key === vlmRef && m.vlm.source === 'custom' && m.vlmApiKey)
    bindings.vlm = { apiBase: m.vlm.apiBase, key: m.vlmApiKey };
  if (JSON.stringify(before ?? {}) === JSON.stringify(bindings)) return;
  await replaceFile(
    { root, path: bindingsPath(root), owned: true },
    before,
    JSON.stringify(bindings) + '\n',
    signal,
  );
}

export async function migrateBindings(root: string, signal: AbortSignal, source: Source) {
  if (source.local?.owned && !source.bindings && source.settings.management)
    await writeBindings(root, signal, undefined, source.document, source.settings.management);
}

export async function saveConfiguration(
  profileDir: string,
  signal: AbortSignal,
  next: OpenVikingSecret,
  previous: Source | undefined,
  backfill?: Groups,
  adminMs = defaults.openVikingHost.adminMs,
) {
  const m = next.management;
  if (!m) return next;
  const owned = m.mode === 'managed';
  const path = join(profileDir, 'dev-doc/openviking/ov.conf');
  let source = previous;
  if (owned && !source?.local?.owned) {
    const document = await readJson(path, profileDir, signal);
    if (JSON.stringify(document) !== JSON.stringify(source?.managedDocument)) throw conflict();
    // Reuse the destination snapshot, never the external service's storage or credentials.
    source = document
      ? { document, settings: next, local: { path, root: profileDir, owned: true } }
      : undefined;
  } else if (
    !owned &&
    (!source || source.local?.owned || source.settings.baseUrl !== next.baseUrl)
  ) {
    source = await readExistingConfig(profileDir, signal, next, false, false, adminMs);
    if (!source) throw failure();
    if (previous) throw conflict();
  }
  const doc = source?.document ?? {};
  const embedding = optionalObject(doc.embedding);
  const dense = optionalObject(embedding.dense);
  const vlm = optionalObject(doc.vlm);
  const data = join(dirname(path), 'data');
  const general = m.vlm.source === 'general';
  const groups = backfill ?? {
    embedding: !!(
      m.embedding.model ||
      m.embedding.apiBase ||
      m.embedding.dimension ||
      m.embeddingApiKey
    ),
    vlm: !!(m.vlm.model || m.vlm.apiBase || m.vlm.providerId || m.vlmApiKey),
  };
  if (
    groups.vlm &&
    general &&
    !owned &&
    vlm.source !== 'general' &&
    (!vlm.model || reusableVlm(text(vlm.model)))
  )
    throw new AppError(ovErrors.generalModelUnavailable, 409);
  const key = (old: JsonObject, base: string, value: string, env: string) => {
    if (old.api_base !== base && old.api_key && (!value || value === old.api_key))
      throw new AppError(ovErrors.configKeyRequired, 409);
    if (owned) return env;
    // A new destination can already have credentials the form has never seen.
    return value || (previous && secret(old.api_key) ? '' : (old.api_key ?? ''));
  };
  const updated: JsonObject = {
    ...doc,
    ...(owned && (!backfill || !source)
      ? {
          server: {
            ...optionalObject(doc.server),
            host: '127.0.0.1',
            port: m.port,
            auth_mode: 'dev',
          },
          storage: doc.storage ?? {
            workspace: data,
            agfs: { backend: 'local' },
            vectordb: { backend: 'local', path: join(data, 'vectordb') },
          },
        }
      : {}),
  };
  if (groups.embedding)
    updated.embedding = {
      ...embedding,
      dense: {
        ...dense,
        ...(embedding.dense ? {} : { provider: 'openai' }),
        model: m.embedding.model,
        dimension: m.embedding.dimension,
        api_base: m.embedding.apiBase,
        api_key: key(dense, m.embedding.apiBase, m.embeddingApiKey, embeddingRef),
      },
    };
  else if (!backfill && previous === source && embedding.dense) {
    const { dense: _dense, ...other } = embedding;
    if (Object.keys(other).length) updated.embedding = other;
    else delete updated.embedding;
  }
  if (groups.vlm)
    updated.vlm = general
      ? owned
        ? {
            ...vlm,
            provider: 'openai',
            model: modelRef,
            api_base: '${DEVDOC_OV_BASE}',
            api_key: vlmRef,
          }
        : vlm
      : {
          ...vlm,
          ...(vlm.source ? { source: 'custom' } : {}),
          provider: 'openai',
          model: m.vlm.model,
          api_base: m.vlm.apiBase,
          api_key: key(vlm, m.vlm.apiBase, m.vlmApiKey, vlmRef),
        };
  else if (
    !backfill &&
    previous === source &&
    !(general && (vlm.model === modelRef || (vlm.model && !reusableVlm(text(vlm.model)))))
  )
    delete updated.vlm;
  const content = JSON.stringify(updated, null, 2) + '\n';
  if (Buffer.byteLength(content) > MAX_CONFIG_BYTES) throw invalid();
  const before =
    owned && !previous?.local?.owned
      ? await readJson(bindingsPath(profileDir), profileDir, signal)
      : previous?.bindings;
  if (source?.revision) {
    if (!source.writable) throw new AppError(ovErrors.configAccessDenied, 403);
    await admin(next, signal, adminMs, { content, revision: source.revision });
  } else
    await replaceFile(
      source?.local ?? { path, root: profileDir, owned: true },
      source?.document,
      content,
      signal,
    );
  if (owned) {
    try {
      await writeBindings(profileDir, signal, before, updated, m);
    } catch {
      throw new AppError(ovErrors.configurationPartial, 409);
    }
  }
  return next;
}
