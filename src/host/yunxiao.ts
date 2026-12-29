import { transportErrors } from '../shared/errors/transport';
import { workspaceErrors } from '../shared/errors/workspace';
import { yxErrors } from '../shared/errors/yx';
import { DOCUMENT_TEXT_BYTES } from '../shared/protocol';
import { requirementPath } from '../shared/documentNames';
import { defaults } from '../shared/defaults';
import { settingsErrors } from '../shared/errors/settings';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { parseFiles, parseFile } from '../shared/files';
import { AppError, parseContext, record, string } from '../shared/workspace';
import {
  identifier,
  importedRequirement,
  MAX_YUNXIAO_RESPONSE_BYTES,
  attachmentPart,
  storedPart,
  sidecarNames,
  sidecars,
  replacementCommand,
  type YunxiaoCommand,
} from '../shared/yunxiao';
import type { HostContext } from './contracts';
import { markdown, literal } from './yunxiaoMarkdown';

type Credentials = HostContext['credentials'];
type Config = { org: string; project: string; token: string };
type Row = Record<string, unknown>;
const key = 'dev-doc/yunxiao';

// A profile must never be able to redirect a credential-bearing request.
const API_BASE = 'https://openapi-rdc.aliyuncs.com/oapi/v1/';
const WEB_ORIGIN = 'https://devops.aliyun.com';
const SEARCH_PAGE_SIZE = 200;
const SEARCH_WINDOW = 10_000;
const DOWNLOAD_SNIFF_BYTES = 128;
const MAX_LIST_PAGES = 32;
const MAX_REQUESTS = 200;
const MAX_OPERATION_BYTES = 64_000_000;

function config(value: unknown): Config {
  if (value === undefined) return { org: '', project: '', token: '' };
  const data = record(record(value).payload);
  if (typeof data.org !== 'string' || typeof data.token !== 'string')
    throw new AppError(yxErrors.config);
  return {
    org: data.org,
    project: data.project ? identifier(data.project) : '',
    token: data.token,
  };
}
// Revisions are opaque, profile-local and invalidated by a Host restart.
const revisionKey = randomBytes(32);
function status({ org, project, token }: Config) {
  const revision = createHmac('sha256', revisionKey)
    .update(JSON.stringify([org, project, token]))
    .digest('hex');
  return { org, project, configured: !!token, revision };
}
export async function yunxiaoSettings(
  service: Credentials,
  input: Exclude<YunxiaoCommand, { workspaceId: string }>,
  signal: AbortSignal,
  limits = defaults.yunxiao,
) {
  if (!service) throw new AppError(yxErrors.config);
  if (input.operation === 'readYunxiao') return status(config(await service.readRecord(key)));
  const prepare = (value: unknown): Config => {
    signal.throwIfAborted();
    const previous = config(value);
    if (status(previous).revision !== input.expectedRevision)
      throw new AppError(settingsErrors.settingsConflict, 409);
    if (input.operation === 'clearYunxiao') return { ...previous, token: '' };
    const token = input.token || previous.token;
    if (!token) throw new AppError(yxErrors.config);
    return { org: input.org, project: input.project, token };
  };
  if (input.operation === 'testYunxiao') {
    const saved = await service.readRecord(key);
    const { org, project, token } = prepare(saved);
    const { api, list } = remote(token, signal, limits);
    try {
      let organization = org;
      if (!organization) {
        const orgs = await list('platform/organizations');
        if (orgs.length !== 1) throw new AppError(yxErrors.org);
        organization = identifier(orgs[0].id);
      }
      const root = 'projex/organizations/' + identifier(organization);
      const { value } = project
        ? await api(root + '/workitems:search', {
            spaceId: project,
            category: 'Req',
            page: 1,
            perPage: 1,
          })
        : await api(root + '/projects');
      if (!Array.isArray(value)) throw new AppError(yxErrors.api);
      return status(config(saved));
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof AppError) throw cause;
      throw new AppError(yxErrors.api, 502);
    }
  }
  const updated = await service.modifyRecord(key, async (current) => ({
    kind: 'grant',
    payload: prepare(current),
  }));
  return status(config(updated));
}

/** The PAT never follows redirects or leaves the fixed OpenAPI origin. */
function remote(token: string, signal: AbortSignal, limits: typeof defaults.yunxiao) {
  let budget = MAX_OPERATION_BYTES,
    requests = 0;
  async function get(url: string, api: boolean, query?: Row) {
    if (++requests > MAX_REQUESTS) throw new AppError(yxErrors.limit);
    const response = await fetch(url, {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(api ? limits.apiMs : limits.downloadMs),
      ]),
      redirect: 'error',
      headers: api ? { 'x-yunxiao-token': token, 'Content-Type': 'application/json' } : {},
      ...(query ? { method: 'POST', body: JSON.stringify(query) } : {}),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new AppError(
        !api
          ? yxErrors.download
          : [401, 403].includes(response.status)
            ? yxErrors.denied
            : yxErrors.api,
        502,
      );
    }
    const chunks: Buffer[] = [];
    let count = 0;
    for await (const chunk of response.body) {
      count += chunk.length;
      budget -= chunk.length;
      if (count > MAX_YUNXIAO_RESPONSE_BYTES || budget < 0) throw new AppError(yxErrors.limit);
      chunks.push(Buffer.from(chunk));
    }
    return { bytes: Buffer.concat(chunks), headers: response.headers };
  }
  async function api(path: string, query?: Row) {
    const { bytes, headers } = await get(API_BASE + path, true, query);
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return { value, headers };
  }
  async function list(path: string) {
    const rows: Row[] = [];
    let page = '',
      total: number | undefined;
    const seen = new Set<string>();
    do {
      if (seen.has(page) || seen.size >= MAX_LIST_PAGES) throw new AppError(yxErrors.api);
      seen.add(page);
      const { value, headers } = await api(path + (page ? '?page=' + page : ''));
      if (!Array.isArray(value)) throw new AppError(yxErrors.api);
      rows.push(...value.map(record));
      if (headers.has('x-total')) total = Number(headers.get('x-total'));
      page = headers.get('x-next-page') ?? '';
      if (page && !/^\d+$/.test(page)) throw new AppError(yxErrors.api);
    } while (page && page !== '0');
    if (total !== undefined && rows.length !== total) throw new AppError(yxErrors.api);
    return rows;
  }
  async function download(file: Row) {
    const url = new URL(string(file.url));
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !/(^|\.)(aliyuncs\.com|aliyun\.com|alipan\.com|teambition\.net|alicdn\.com)$/.test(
        url.hostname,
      )
    )
      throw new AppError(yxErrors.download);
    const { bytes, headers } = await get(url.href, false);
    if (
      !bytes.length ||
      (file.size != null && Number(file.size) !== bytes.length) ||
      headers.get('content-type')?.includes('text/html') ||
      /^\s*<(?:!doctype html|html|Error)/i.test(bytes.subarray(0, DOWNLOAD_SNIFF_BYTES).toString())
    )
      throw new AppError(yxErrors.download);
    return bytes;
  }
  return { api, list, download };
}
function commentTime(row: Row) {
  const value = row.gmtCreate;
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number') {
    const date = new Date(value);
    if (!Number.isSafeInteger(value) || !Number.isFinite(date.getTime()))
      throw new AppError(yxErrors.api, 502);
    return date.toISOString();
  }
  const date = new Date(string(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : string(value);
}
type Pull = Extract<YunxiaoCommand, { workspaceId: string }>;
export async function fetchRequirement(
  service: Credentials,
  input: Pull,
  identity: { id: string; workspace: string },
  worker: { request: (body: unknown, signal: AbortSignal) => Promise<unknown> },
  signal: AbortSignal,
  limits = defaults.yunxiao,
) {
  const { token, org, project } = config(await service?.readRecord(key));
  if (!token) throw new AppError(yxErrors.config);
  const { api, list, download } = remote(token, signal, limits);
  try {
    let body = '';
    let previousId = '';
    let bodyExists = false;
    if (input.operation !== 'lookupRequirement') {
      const { branch, directory, expectedProjectPath } = input;
      const context = parseContext(
        await worker.request({ operation: 'creationContext', ...identity }, signal),
      );
      if (
        !context.identity ||
        context.branch !== branch ||
        context.existingDirectory !== directory ||
        context.ambiguous ||
        context.snapshot.projectPath !== expectedProjectPath
      )
        throw new AppError(workspaceErrors.gitChanged, 409);
      body = requirementPath(context.identity.title);
      const listing = parseFiles(
        await worker.request({ operation: 'listFiles', ...identity, directory }, signal),
      );
      const names = new Set(listing.files.map((f) => f.path));
      bodyExists = names.has(body);
      if (input.operation !== 'pullRequirement') {
        const hash = createHash('sha256');
        let raw = '';
        for (const file of [...sidecars, body]) {
          if (!names.has(file)) throw new AppError(yxErrors.notImported, 409);
          const { text } = parseFile(
            await worker.request(
              { operation: 'readFile', ...identity, directory, path: file, expectedProjectPath },
              signal,
            ),
          );
          hash.update(text).update('\0');
          if (file === sidecarNames.raw) raw = text;
        }
        const expectedRevision = hash.digest('hex');
        if (input.operation === 'updateRequirement' && input.expectedRevision !== expectedRevision)
          throw new AppError(workspaceErrors.fileChanged, 409);
        const saved = importedRequirement(raw);
        if (!saved || saved.serial !== input.serial) throw new AppError(yxErrors.notImported, 409);
        previousId = saved.itemId;
        const { subject } = saved;
        if (input.operation === 'prepareRequirementUpdate') return { subject, expectedRevision };
      }
    }
    let organization = org;
    if (!organization) {
      const orgs = await list('platform/organizations');
      if (orgs.length !== 1) throw new AppError(yxErrors.org);
      organization = identifier(orgs[0].id);
    }
    const root = 'projex/organizations/' + identifier(organization) + '/workitems/';
    async function lookup() {
      if (input.operation === 'updateRequirement')
        return record((await api(root + previousId)).value);
      if (input.operation === 'pullRequirement')
        return record((await api(root + identifier(input.itemId))).value);
      try {
        return record((await api(root + input.serial)).value);
      } catch (error) {
        if (!project || !(error instanceof AppError) || error.code !== yxErrors.api) throw error;
        // SearchWorkitems has a 10,000 item window. Never guess an ID on partial matches.
        for (let page = 1; page <= SEARCH_WINDOW / SEARCH_PAGE_SIZE; page++) {
          const { value, headers } = await api(root.slice(0, -1) + ':search', {
            spaceId: project,
            category: 'Req',
            page,
            perPage: SEARCH_PAGE_SIZE,
          });
          if (!Array.isArray(value)) throw error;
          const match = value.map(record).find((row) => row.serialNumber === input.serial);
          if (match) return record((await api(root + identifier(match.id))).value);
          if (
            !value.length ||
            (!headers.get('x-next-page') && value.length < SEARCH_PAGE_SIZE) ||
            Number(headers.get('x-total') ?? Infinity) <= page * SEARCH_PAGE_SIZE
          )
            break;
        }
        throw error;
      }
    }
    const item = await lookup();
    const subject = string(item.subject),
      itemId = identifier(item.id);
    if (item.serialNumber !== input.serial || !subject.trim())
      throw new AppError(yxErrors.mismatch);
    if (input.operation === 'lookupRequirement') return { subject, itemId };
    if (
      input.operation === 'pullRequirement'
        ? input.subject !== subject || input.itemId !== itemId
        : previousId !== itemId
    )
      throw new AppError(yxErrors.mismatch);
    const { branch, directory, expectedProjectPath } = input;
    const path = root + itemId;
    const comments = await list(path + '/comments');
    const attachments = await list(path + '/attachments');
    const files: Row[] = [];
    const cache = new Map<string, string>();
    async function store(part: string, data: Buffer) {
      signal.throwIfAborted();
      const result = await worker.request(
        {
          operation: 'putRequirement',
          ...identity,
          branch,
          directory,
          expectedProjectPath,
          part,
          base64: data.toString('base64'),
        },
        signal,
      );
      return storedPart(result, part, body);
    }
    async function image(src: string) {
      const url = new URL(src, WEB_ORIGIN);
      const id = url.searchParams.get('fileIdentifier');
      const cacheKey = id ? identifier(id) : url.href;
      const previous = cache.get(cacheKey);
      if (previous) return previous;
      const file = id
        ? record((await api(path + '/files/' + identifier(id))).value)
        : { url: url.href };
      if (id) files.push(file);
      const source = await store('image', await download(file));
      cache.set(cacheKey, source);
      return source;
    }
    const text = await markdown(item.description, item.formatType, image);
    if (input.operation === 'pullRequirement' && bodyExists) {
      const previous = parseFile(
        await worker.request(
          { operation: 'readFile', ...identity, directory, path: body, expectedProjectPath },
          signal,
        ),
      );
      if (previous.text !== text) throw new AppError(yxErrors.exists, 409);
    }
    const replies: string[] = [];
    for (const c of [...comments].sort((a, b) => commentTime(a).localeCompare(commentTime(b)))) {
      const user = c.user ? record(c.user) : {};
      const heading = [
        user.name,
        commentTime(c),
        c.id && '#' + c.id,
        c.parentId && '回复 #' + c.parentId,
      ]
        .filter(Boolean)
        .map((v) => literal(String(v)))
        .join(' · ');
      replies.push(
        (heading ? '## ' + heading + '\n\n' : '') +
          (await markdown(c.content, c.contentFormat, image)),
      );
    }
    const links: string[] = [];
    for (const file of attachments) {
      const name =
        string(file.fileName || file.name)
          .split(/[\\/]/)
          .at(-1) || '附件';
      const ext = name.split('.').at(-1)?.toLowerCase() ?? '';
      const data = await download(file);
      const source = await store(attachmentPart(ext), data);
      links.push('- [' + literal(name) + '](' + source + ') · ' + data.length + ' B');
    }
    const raw = JSON.stringify({ workitem: item, comments, attachments, files }, (k, v: unknown) =>
      k === 'url' && typeof v === 'string' ? v.split('?')[0] : v,
    );
    const documents = {
      comments: replies.join('\n\n---\n\n') || '暂无评论。',
      attachments: links.join('\n') || '暂无附件。',
      raw,
      body: text,
    };
    for (const data of Object.values(documents))
      if (Buffer.byteLength(data) > DOCUMENT_TEXT_BYTES) throw new AppError(yxErrors.limit);
    if (input.operation === 'updateRequirement') {
      const command = replacementCommand(input, input.expectedRevision, documents);
      storedPart(await worker.request({ ...command, ...identity }, signal), 'body', body);
    } else {
      for (const [part, data] of Object.entries(documents)) await store(part, Buffer.from(data));
    }
    return { path: body };
  } catch (error) {
    if (error instanceof AppError) {
      if (error.code === workspaceErrors.directoryExists) throw new AppError(yxErrors.exists, 409);
      throw error;
    }
    throw new AppError(signal.aborted ? transportErrors.requestAborted : yxErrors.api, 502);
  }
}
