import { modelBridgeErrors } from '../shared/errors/modelBridge';
import { ovErrors } from '../shared/errors/ov';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { Branded } from '@deepseek-ai/dsh-brand';
import type {
  HostContext,
  HostLlm,
  HostAttachments,
  HostCallConfig,
  HostPromptPart,
  HostRequestMessage,
  HostStreamChunk,
  HostTokenUsage,
  HostImageRef,
} from './contracts';
import {
  MAX_OV_MODELS,
  parseGeneralModels,
  type GeneralModel,
} from '../shared/openvikingManagement';
import { defaults } from '../shared/defaults';
import { AppError } from '../shared/errors';

const LOOPBACK = '127.0.0.1';
const API_PATH = '/v1';
const CHAT_PATH = `${API_PATH}/chat/completions`;
const API_KEY_BYTES = 32;
const MAX_HEADER_BYTES = 16 * 1024;
const inputLimits = {
  identifierChars: 256,
  contentParts: 256,
  modelChars: 256,
  messages: 256,
  temperature: 2,
  tokens: 1_048_576,
  stops: 4,
  stopChars: 4096,
  tools: 64,
  toolNameChars: 64,
  toolDescriptionChars: 16_384,
} as const;
const outputLimits = {
  chunks: 100_000,
  blocks: 256,
  toolIdChars: 1024,
  toolNameChars: 256,
} as const;
type BridgeCode =
  | (typeof modelBridgeErrors)[keyof typeof modelBridgeErrors]
  | typeof ovErrors.generalModelUnavailable;
const MAX_BODY = 64 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;

class BridgeError extends AppError {}
function failure(code: BridgeCode, status = 400): never {
  throw new BridgeError(code, status);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return failure(modelBridgeErrors.inputInvalid);
  }
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    failure(modelBridgeErrors.fieldUnsupported);
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) failure(modelBridgeErrors.inputInvalid);
  return value;
}
function identifier(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (value.length > inputLimits.identifierChars || /[\u0000-\u001f]/.test(value))
    failure(modelBridgeErrors.inputInvalid);
  return value;
}
function send(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.headersSent) return;
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_OUTPUT) failure(modelBridgeErrors.outputTooLarge, 502);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    connection: 'close',
  });
  response.end(body);
}

type InputPart =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      data: Uint8Array;
      mediaType: HostImageRef['mediaType'];
    };
interface InputMessage {
  role: 'system' | 'developer' | 'user' | 'assistant';
  content: InputPart[];
}
interface CallInput {
  alias: string;
  messages: InputMessage[];
  controls: Pick<HostCallConfig, 'temperature' | 'maxTokens' | 'stop'>;
  tools?: { name: string; description: string; parameters: Record<string, unknown> }[];
}

function content(input: unknown, role: InputMessage['role']): InputPart[] {
  if (typeof input === 'string') return [{ type: 'text', text: input }];
  if (!Array.isArray(input) || input.length === 0 || input.length > inputLimits.contentParts) {
    failure(modelBridgeErrors.contentInvalid);
  }
  return input.map((value) => {
    const part = object(value);
    if (part.type === 'text') {
      only(part, ['type', 'text']);
      return { type: 'text', text: text(part.text, MAX_BODY) };
    }
    if (part.type !== 'image_url' || role !== 'user') failure(modelBridgeErrors.contentUnsupported);
    only(part, ['type', 'image_url']);
    const image = object(part.image_url);
    only(image, ['url', 'detail']);
    if (
      image.detail !== undefined &&
      (typeof image.detail !== 'string' || !['auto', 'low', 'high'].includes(image.detail))
    ) {
      failure(modelBridgeErrors.imageInvalid);
    }
    const url = text(image.url, MAX_BODY);
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match) failure(modelBridgeErrors.remoteImageUnsupported);
    const mediaType = match[1];
    if (
      mediaType !== 'image/png' &&
      mediaType !== 'image/jpeg' &&
      mediaType !== 'image/webp' &&
      mediaType !== 'image/gif'
    )
      failure(modelBridgeErrors.imageInvalid);
    const data = Buffer.from(match[2], 'base64');
    if (!data.length || data.toString('base64') !== match[2])
      failure(modelBridgeErrors.imageInvalid);
    return { type: 'image', mediaType, data };
  });
}
function parseInput(value: unknown): CallInput {
  const body = object(value);
  only(body, ['model', 'messages', 'stream', 'temperature', 'max_tokens', 'stop', 'tools']);
  if (body.stream !== undefined && body.stream !== false)
    failure(modelBridgeErrors.streamUnsupported);
  const alias = text(body.model, inputLimits.modelChars);
  if (
    !Array.isArray(body.messages) ||
    !body.messages.length ||
    body.messages.length > inputLimits.messages
  ) {
    failure(modelBridgeErrors.messagesInvalid);
  }
  const messages = body.messages.map((value): InputMessage => {
    const message = object(value);
    only(message, ['role', 'content']);
    const role = message.role;
    if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') {
      failure(modelBridgeErrors.roleUnsupported);
    }
    return { role, content: content(message.content, role) };
  });
  if (!messages.some((message) => message.role === 'user'))
    failure(modelBridgeErrors.messagesInvalid);
  const controls: CallInput['controls'] = {};
  if (body.temperature !== undefined) {
    if (
      typeof body.temperature !== 'number' ||
      !Number.isFinite(body.temperature) ||
      body.temperature < 0 ||
      body.temperature > inputLimits.temperature
    )
      failure(modelBridgeErrors.inputInvalid);
    controls.temperature = body.temperature;
  }
  if (body.max_tokens !== undefined) {
    if (
      typeof body.max_tokens !== 'number' ||
      !Number.isSafeInteger(body.max_tokens) ||
      body.max_tokens < 1 ||
      body.max_tokens > inputLimits.tokens
    )
      failure(modelBridgeErrors.inputInvalid);
    controls.maxTokens = body.max_tokens;
  }
  if (body.stop !== undefined && body.stop !== null) {
    const stops = typeof body.stop === 'string' ? [body.stop] : body.stop;
    if (!Array.isArray(stops) || !stops.length || stops.length > inputLimits.stops)
      failure(modelBridgeErrors.inputInvalid);
    controls.stop = stops.map((stop) => {
      const value = text(stop, inputLimits.stopChars);
      if (!value) failure(modelBridgeErrors.inputInvalid);
      return value;
    });
  }
  let tools: CallInput['tools'];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > inputLimits.tools)
      failure(modelBridgeErrors.inputInvalid);
    tools = body.tools.map((value) => {
      const tool = object(value);
      only(tool, ['type', 'function']);
      if (tool.type !== 'function') failure(modelBridgeErrors.inputInvalid);
      const fn = object(tool.function);
      only(fn, ['name', 'description', 'parameters']);
      const name = text(fn.name, inputLimits.toolNameChars);
      if (!/^[A-Za-z0-9_-]+$/.test(name)) failure(modelBridgeErrors.inputInvalid);
      return {
        name,
        description:
          fn.description === undefined
            ? ''
            : text(fn.description, inputLimits.toolDescriptionChars),
        parameters: object(fn.parameters),
      };
    });
  }
  return { alias, messages, controls, ...(tools === undefined ? {} : { tools }) };
}

async function readInput(request: IncomingMessage, signal: AbortSignal): Promise<CallInput> {
  if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
    failure(modelBridgeErrors.encodingUnsupported, 415);
  }
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')
  ) {
    failure(modelBridgeErrors.contentTypeInvalid, 415);
  }
  const length = request.headers['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) {
    failure(modelBridgeErrors.payloadTooLarge, 413);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    signal.throwIfAborted();
    if (!Buffer.isBuffer(chunk)) failure(modelBridgeErrors.inputInvalid);
    size += chunk.length;
    if (size > MAX_BODY) failure(modelBridgeErrors.payloadTooLarge, 413);
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return failure(modelBridgeErrors.jsonInvalid);
  }
  return parseInput(value);
}

/** Owns a private OpenAI endpoint; only catalog entries may cross into Client settings.
 * Connection aliases freeze routes until close. Provider credentials never leave DSH.
 * The parent owns close and must await it when its Worker/process stops.
 */
export class GeneralModelBridge {
  private readonly apiKey = randomBytes(API_KEY_BYTES).toString('base64url');
  private readonly routes = new Map<string, GeneralModel>();
  private readonly owned = new Set<Promise<unknown>>();
  private readonly requests = new Set<AbortController>();
  private server?: Server;
  private starting?: Promise<string>;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly ctx: Pick<HostContext, 'llm' | 'attachments'>,
    private readonly limits = defaults.modelBridge,
  ) {}

  /** Cordis get is the supported optional lookup; direct fields also support plain service objects. */
  private lookup(name: 'llm' | 'attachments'): unknown {
    const get: unknown = Reflect.get(this.ctx, 'get');
    return typeof get === 'function' ? Reflect.apply(get, this.ctx, [name]) : this.ctx[name];
  }
  private llm(): HostLlm | undefined {
    const value = this.lookup('llm');
    if (value === undefined) return undefined;
    if (
      !value ||
      typeof value !== 'object' ||
      !('listProviders' in value) ||
      typeof value.listProviders !== 'function' ||
      !('listModels' in value) ||
      typeof value.listModels !== 'function' ||
      !('prepareCall' in value) ||
      typeof value.prepareCall !== 'function'
    )
      failure(ovErrors.generalModelUnavailable, 503);
    // The lookup returns the trusted, in-process public service, not wire data.
    return value as HostLlm;
  }
  private attachments(): HostAttachments {
    const value = this.lookup('attachments');
    if (
      !value ||
      typeof value !== 'object' ||
      !('saveImages' in value) ||
      typeof value.saveImages !== 'function'
    )
      failure(modelBridgeErrors.imagesUnavailable, 503);
    return value as HostAttachments;
  }
  private track<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => this.owned.delete(tracked));
    this.owned.add(tracked);
    return tracked;
  }
  private assertOpen(): void {
    if (this.closed) failure(modelBridgeErrors.closed, 503);
  }

  catalog(): Promise<GeneralModel[]> {
    this.assertOpen();
    return this.track(this.readCatalog());
  }
  private async readCatalog(): Promise<GeneralModel[]> {
    try {
      return await this.loadCatalog();
    } catch (error) {
      if (error instanceof AppError) throw error;
      return failure(modelBridgeErrors.catalogFailed, 503);
    }
  }
  private async loadCatalog(): Promise<GeneralModel[]> {
    const llm = this.llm();
    if (!llm) return [];
    const result: GeneralModel[] = [];
    const providers = llm.listProviders();
    if (providers.length > MAX_OV_MODELS) failure(modelBridgeErrors.catalogTooLarge, 503);
    for (const provider of providers) {
      this.assertOpen();
      const models = await llm.listModels(provider.id);
      if (result.length + models.length > MAX_OV_MODELS)
        failure(modelBridgeErrors.catalogTooLarge, 503);
      for (const model of models) {
        result.push({
          providerId: provider.id,
          providerName: provider.name,
          model: model.id,
          visionSupported: model.inputModalities?.includes('image') ?? null,
        });
      }
    }
    this.assertOpen();
    return parseGeneralModels(result);
  }
  selection(providerId?: string, model?: string): Promise<GeneralModel> {
    this.assertOpen();
    return this.track(this.select(providerId, model));
  }
  private async select(providerId?: string, model?: string): Promise<GeneralModel> {
    providerId = identifier(providerId);
    model = identifier(model);
    if (!this.llm()) failure(ovErrors.generalModelUnavailable, 503);
    const selected = (await this.readCatalog()).find(
      (entry) =>
        (providerId === undefined || entry.providerId === providerId) &&
        (model === undefined || entry.model === model),
    );
    if (!selected) failure(modelBridgeErrors.required, 503);
    return selected;
  }
  connection(
    providerId?: string,
    model?: string,
  ): Promise<{ model: string; apiBase: string; apiKey: string }> {
    this.assertOpen();
    return this.track(this.connect(providerId, model));
  }
  private async connect(providerId?: string, model?: string) {
    const selected = await this.select(providerId, model);
    this.assertOpen();
    const apiBase = await (this.starting ??= this.listen());
    this.assertOpen();
    let alias = [...this.routes].find(
      ([, route]) => route.providerId === selected.providerId && route.model === selected.model,
    )?.[0];
    if (!alias) {
      if (this.routes.size >= this.limits.routes) failure(modelBridgeErrors.routesFull, 503);
      alias = `devdoc-general-${randomUUID()}`;
      this.routes.set(alias, { ...selected });
    }
    return { model: alias, apiBase, apiKey: this.apiKey };
  }
  private async listen(): Promise<string> {
    const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (request, response) => {
      // Ownership is registered synchronously, before the handler can await any service.
      this.track(this.handle(request, response)).catch(() => response.destroy());
    });
    this.server = server;
    server.maxConnections = this.limits.concurrency + 4;
    server.headersTimeout = this.limits.headersMs;
    server.requestTimeout = this.limits.requestMs;
    server.keepAliveTimeout = this.limits.keepAliveMs;
    server.unref();
    await new Promise<void>((resolve, reject) => {
      const error = () => reject(new BridgeError(modelBridgeErrors.listenFailed, 503));
      server.once('error', error);
      server.listen(0, LOOPBACK, () => {
        server.removeListener('error', error);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') failure(modelBridgeErrors.listenFailed, 503);
    return `http://${LOOPBACK}:${address.port}${API_PATH}`;
  }
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => controller?.abort();
    const disconnected = () => {
      if (!response.writableEnded) abort();
    };
    const destroy = () => request.destroy();
    try {
      this.assertOpen();
      if (request.method !== 'POST' || request.url !== CHAT_PATH) {
        failure(modelBridgeErrors.routeNotFound, 404);
      }
      const address = this.server?.address();
      if (
        !address ||
        typeof address === 'string' ||
        request.headers.host !== `${LOOPBACK}:${address.port}` ||
        request.headers.origin !== undefined
      ) {
        failure(modelBridgeErrors.originDenied, 403);
      }
      const actual = Buffer.from(request.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${this.apiKey}`);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        failure(modelBridgeErrors.unauthorized, 401);
      }
      if (this.requests.size >= this.limits.concurrency) failure(modelBridgeErrors.busy, 429);
      controller = new AbortController();
      this.requests.add(controller);
      request.once('aborted', abort);
      response.once('close', disconnected);
      controller.signal.addEventListener('abort', destroy, { once: true });
      timer = setTimeout(abort, this.limits.requestMs);
      timer.unref();
      const input = await readInput(request, controller.signal);
      const route = this.routes.get(input.alias);
      if (!route) failure(modelBridgeErrors.routeInvalid);
      const result = await this.call(input, route, controller.signal);
      controller.signal.throwIfAborted();
      this.assertOpen();
      send(response, 200, result);
    } catch (error) {
      // Never serialize provider exceptions: they can contain provider credentials and request bodies.
      const failure =
        error instanceof BridgeError ? error : new BridgeError(modelBridgeErrors.callFailed, 502);
      send(response, failure.status, {
        error: {
          code: failure.code,
          message: failure.code,
          type: failure.status === 401 ? 'authentication_error' : 'invalid_request_error',
        },
      });
    } finally {
      if (timer) clearTimeout(timer);
      request.removeListener('aborted', abort);
      response.removeListener('close', disconnected);
      controller?.signal.removeEventListener('abort', destroy);
      if (controller) this.requests.delete(controller);
      // Rejected uploads must not retain a socket or continue consuming a body.
      if (!request.complete && !request.destroyed) response.once('finish', () => request.destroy());
    }
  }
  private async call(input: CallInput, route: GeneralModel, signal: AbortSignal) {
    const llm = this.llm();
    if (!llm) failure(ovErrors.generalModelUnavailable, 503);
    signal.throwIfAborted();
    const prepared = await llm.prepareCall(
      { provider: route.providerId, model: route.model, ...input.controls },
      signal,
    );
    signal.throwIfAborted();
    const hasImages = input.messages.some((message) =>
      message.content.some((part) => part.type === 'image'),
    );
    if (hasImages && prepared.inputModalities && !prepared.inputModalities.includes('image')) {
      failure(modelBridgeErrors.visionUnsupported);
    }
    const messages: HostRequestMessage[] = [];
    const system: string[] = [];
    for (const message of input.messages) {
      signal.throwIfAborted();
      const images = message.content.filter((part) => part.type === 'image');
      // saveImages has no cancellation parameter; this owned request awaits it even after abort.
      const refs = images.length ? await this.attachments().saveImages(images) : [];
      signal.throwIfAborted();
      let index = 0;
      const parts: HostPromptPart[] = message.content.map((part) => {
        if (part.type === 'text') return part;
        const attachment = refs[index++];
        if (!attachment) failure(modelBridgeErrors.imagesUnavailable, 503);
        return { type: 'image', attachment };
      });
      if (message.role === 'system' || message.role === 'developer') {
        system.push(parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n'));
      } else if (message.role === 'user') {
        messages.push({ role: 'user', content: parts });
      } else {
        messages.push({
          id: brandString<Branded<'MessageId'>>(randomUUID()),
          role: 'assistant',
          content: parts,
          source: { kind: 'model', provider: route.providerId, model: route.model },
        });
      }
    }
    const blocks = new Map<
      number,
      { type: string; text: string; id?: string; name?: string; arguments: string }
    >();
    let budget = 0;
    let chunks = 0;
    let finish: string | undefined;
    let usage: HostTokenUsage | undefined;
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages,
      system: system.join('\n\n'),
      ...(input.tools === undefined ? {} : { tools: input.tools }),
      signal,
    })) {
      signal.throwIfAborted();
      budget += Buffer.byteLength(JSON.stringify(chunk));
      if (budget > MAX_OUTPUT || ++chunks > outputLimits.chunks)
        failure(modelBridgeErrors.outputTooLarge, 502);
      if (finish !== undefined) failure(modelBridgeErrors.streamInvalid, 502);
      if (chunk.type === 'usage') {
        usage = chunk.usage;
        continue;
      }
      if (chunk.type === 'finish') {
        if (
          chunk.reason.kind !== 'stop' &&
          chunk.reason.kind !== 'max-tokens' &&
          chunk.reason.kind !== 'tool-calls'
        ) {
          failure(modelBridgeErrors.callFailed, 502);
        }
        finish = chunk.reason.kind;
        continue;
      }
      this.consume(chunk, blocks);
    }
    signal.throwIfAborted();
    if (finish === undefined) failure(modelBridgeErrors.streamIncomplete, 502);
    const ordered = [...blocks].sort(([a], [b]) => a - b).map(([, block]) => block);
    const toolCalls = ordered
      .filter((block) => block.type === 'tool-call')
      .map((block) => {
        if (!block.id || !block.name) failure(modelBridgeErrors.streamInvalid, 502);
        return {
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: block.arguments },
        };
      });
    const prompt =
      (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0);
    const completion = usage?.outputTokens ?? 0;
    return {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: input.alias,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: ordered
              .filter((block) => block.type === 'text')
              .map((block) => block.text)
              .join(''),
            ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          },
          finish_reason:
            finish === 'max-tokens'
              ? 'length'
              : toolCalls.length || finish === 'tool-calls'
                ? 'tool_calls'
                : 'stop',
        },
      ],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: usage?.totalTokens ?? prompt + completion,
      },
    };
  }
  private consume(
    chunk: Exclude<HostStreamChunk, { type: 'usage' | 'finish' }>,
    blocks: Map<
      number,
      { type: string; text: string; id?: string; name?: string; arguments: string }
    >,
  ): void {
    if (!Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= outputLimits.blocks)
      failure(modelBridgeErrors.streamInvalid, 502);
    const type =
      chunk.type === 'block-start'
        ? chunk.blockType
        : chunk.type === 'block-end'
          ? chunk.block.type
          : chunk.type === 'tool-call-delta'
            ? 'tool-call'
            : chunk.type === 'reasoning-delta'
              ? 'reasoning'
              : 'text';
    if (!['text', 'reasoning', 'tool-call'].includes(type))
      failure(modelBridgeErrors.outputUnsupported, 502);
    let block = blocks.get(chunk.index);
    if (!block) {
      block = { type, text: '', arguments: '' };
      blocks.set(chunk.index, block);
    }
    if (block.type !== type) failure(modelBridgeErrors.streamInvalid, 502);
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') block.text += chunk.text;
    if (chunk.type === 'tool-call-delta') {
      block.id = chunk.id;
      block.name = chunk.name ?? block.name;
      block.arguments += chunk.argumentsDelta;
    }
    if (chunk.type === 'block-end') {
      const final = object(chunk.block);
      if (type === 'text' || type === 'reasoning') block.text = text(final.text, MAX_OUTPUT);
      if (type === 'tool-call') {
        block.id = text(final.id, outputLimits.toolIdChars);
        block.name = text(final.name, outputLimits.toolNameChars);
        block.arguments = text(final.arguments, MAX_OUTPUT);
      }
    }
  }
  /** Stops admission immediately, aborts I/O, and awaits every owned request and service call. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.routes.clear();
    for (const controller of this.requests) controller.abort();
    this.closing = this.finishClose();
    return this.closing;
  }
  private async finishClose(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    const server = this.server;
    const closing = server
      ? new Promise<void>((resolve, reject) => {
          server.close((error) =>
            error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')
              ? reject(error)
              : resolve(),
          );
          server.closeAllConnections();
        })
      : Promise.resolve();
    await Promise.all([closing, Promise.allSettled([...this.owned])]);
    this.server = undefined;
    this.starting = undefined;
  }
}
