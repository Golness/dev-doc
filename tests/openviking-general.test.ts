import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { brandString, type Branded } from '@deepseek-ai/dsh-brand';
import { GeneralModelBridge } from '../src/host/openvikingGeneralModel';
import type { HostLlm, HostAttachments, HostStreamChunk } from '../src/host/contracts';
import { AppError } from '../src/shared/errors';
import { parseGeneralModels } from '../src/shared/openvikingManagement';

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type Options = Parameters<Awaited<ReturnType<HostLlm['prepareCall']>>['stream']>[0];
async function* answer(): AsyncIterable<HostStreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text: 'caption' };
  const block = { type: 'text', text: 'caption' };
  yield { type: 'block-end', index: 0, block };
  yield {
    type: 'usage',
    usage: { inputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, outputTokens: 5 },
  };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
function fixture(t: TestContext) {
  const calls: Options[] = [];
  const images: Parameters<HostAttachments['saveImages']>[0][] = [];
  const llm: HostLlm = {
    listProviders: () => [
      { id: 'native', name: 'Native DSH' },
      { id: 'custom', name: 'Custom' },
    ],
    async listModels(provider) {
      return [
        { provider, id: 'vision', name: 'Vision', inputModalities: ['text', 'image'] },
        { provider, id: 'text', name: 'Text', inputModalities: ['text'] },
      ];
    },
    async prepareCall(config) {
      return {
        config: { ...config, maxTokens: config.maxTokens ?? 4096 },
        inputModalities: ['text', 'image'],
        stream(options) {
          calls.push(options);
          return answer();
        },
      };
    },
  };
  const attachments: HostAttachments = {
    async saveImages(inputs) {
      images.push(inputs);
      return inputs.map((input) => ({
        attachmentId: brandString<Branded<'AttachmentId'>>('image-id'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
      }));
    },
  };
  const bridge = new GeneralModelBridge({ llm, attachments });
  t.after(() => bridge.close());
  return { bridge, llm, attachments, calls, images };
}
type Connection = Awaited<ReturnType<GeneralModelBridge['connection']>>;
function post(connection: Connection, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
  return fetch(`${connection.apiBase}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${connection.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: connection.model,
      messages: [{ role: 'user', content: 'describe' }],
      ...extra,
    }),
    signal,
  });
}
function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test('catalog uses exact public schema; absent optional services fail only when selected', async () => {
  const bridge = new GeneralModelBridge({});
  assert.deepEqual(await bridge.catalog(), []);
  await assert.rejects(
    bridge.connection(),
    (error) => error instanceof AppError && error.code === 'OV_GENERAL_MODEL_UNAVAILABLE',
  );
  await bridge.close();
});
test('catalog includes native and custom routes and preserves modality uncertainty', async (t) => {
  const f = fixture(t);
  const entries = await f.bridge.catalog();
  assert.deepEqual(parseGeneralModels(entries), entries);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].visionSupported, true);
  assert.equal(entries[1].visionSupported, false);
  assert.deepEqual(await f.bridge.selection('', ''), entries[0]);
  f.llm.listModels = async (provider) => [{ provider, id: 'unknown', name: 'Unknown' }];
  assert.equal((await f.bridge.catalog())[0].visionSupported, null);
  f.llm.listModels = async () => {
    throw new Error('provider-secret');
  };
  await assert.rejects(
    f.bridge.catalog(),
    (error) =>
      error instanceof AppError &&
      error.code === 'OV_GENERAL_MODEL_CATALOG_FAILED' &&
      !error.message.includes('secret'),
  );
});
test('real loopback calls freeze aliases, use prepared defaults, and account for cached prompt tokens', async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.bridge.connection(), f.bridge.connection('custom', 'text')]);
  assert.equal(a.apiBase, b.apiBase);
  assert.notEqual(a.model, b.model);
  assert.equal(a.apiKey.length, 43);
  for (const connection of [b, a]) {
    const response = await post(connection);
    assert.equal(response.status, 200);
    const result = object(await response.json());
    assert.equal(result.model, connection.model);
    assert.deepEqual(result.usage, { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 });
  }
  assert.equal(f.calls[0].provider, 'custom');
  assert.equal(f.calls[1].provider, 'native');
  assert.equal(f.calls[1].maxTokens, 4096);
  assert.equal((await post(a, { model: 'vision' })).status, 400);
  assert.equal(f.calls.length, 2);
});
test('text, instructions, assistant identity and inline image batches follow actual DSH request types', async (t) => {
  const f = fixture(t);
  const connection = await f.bridge.connection();
  const image = {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,AQID', detail: 'high' },
  };
  const response = await post(connection, {
    temperature: 0,
    max_tokens: 33,
    stop: 'done',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system' }] },
      { role: 'developer', content: 'developer' },
      { role: 'assistant', content: 'prior' },
      { role: 'user', content: [{ type: 'text', text: 'question' }, image, image] },
    ],
  });
  assert.equal(response.status, 200);
  assert.equal(f.images.length, 1);
  assert.deepEqual(
    f.images[0].map((image) => [...image.data]),
    [
      [1, 2, 3],
      [1, 2, 3],
    ],
  );
  const call = f.calls[0];
  assert.equal(call.system, 'system\n\ndeveloper');
  assert.equal(call.temperature, 0);
  assert.equal(call.maxTokens, 33);
  assert.deepEqual(call.stop, ['done']);
  assert.equal(call.messages[0].role, 'assistant');
  if (call.messages[0].role === 'assistant') {
    assert.ok(call.messages[0].id);
    assert.deepEqual(call.messages[0].source, {
      kind: 'model',
      provider: 'native',
      model: 'vision',
    });
  }
  assert.equal(call.messages[1].content[1].type, 'image');
});
test('strict validation rejects external images, malformed inputs and unsupported fields before side effects', async (t) => {
  const f = fixture(t);
  const connection = await f.bridge.connection();
  for (const extra of [
    { stream: true },
    { stream: 'false' },
    { temperature: -1 },
    { max_tokens: 0 },
    { stop: [1] },
    { messages: [] },
    { messages: [{ role: 'tool', content: 'x' }] },
    { tools: [{}] },
    { unknown: true },
    ...['https://example.com/image.png', 'file:///secret', 'data:image/png;base64,AB=='].map(
      (url) => ({
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }],
      }),
    ),
  ])
    assert.equal((await post(connection, extra)).status, 400);
  assert.equal(f.calls.length, 0);
  assert.equal(f.images.length, 0);
  const denied = await fetch(`${connection.apiBase}/chat/completions`, { method: 'POST' });
  assert.equal(denied.status, 401);
  assert.equal((await fetch(`${connection.apiBase}/models`)).status, 404);
  const origin = await fetch(`${connection.apiBase}/chat/completions`, {
    method: 'POST',
    headers: { origin: 'https://example.com', authorization: `Bearer ${connection.apiKey}` },
  });
  assert.equal(origin.status, 403);
});
test('connection routes are bounded to 16 without evicting existing process routes', async (t) => {
  const f = fixture(t);
  f.llm.listModels = async (provider) =>
    Array.from({ length: 17 }, (_, i) => ({ provider, id: `model-${i}`, name: `Model ${i}` }));
  const first = await f.bridge.connection('native', 'model-0');
  for (let i = 1; i < 16; i++) await f.bridge.connection('native', `model-${i}`);
  await assert.rejects(
    f.bridge.connection('native', 'model-16'),
    (error) => error instanceof AppError && error.code === 'OV_GENERAL_MODEL_ROUTES_FULL',
  );
  assert.deepEqual(await f.bridge.connection('native', 'model-0'), first);
  assert.equal((await post(first)).status, 200);
});
test('close aborts stream signals and waits for actual stream cleanup; admission remains bounded', async (t) => {
  const f = fixture(t);
  const entered = deferred(),
    cancelled = deferred(),
    cleanup = deferred();
  let active = 0;
  f.llm.prepareCall = async (config) => ({
    config,
    async *stream(options) {
      options.signal?.addEventListener('abort', cancelled.resolve, { once: true });
      if (++active === 4) entered.resolve();
      await cancelled.promise;
      await cleanup.promise;
    },
  });
  const connection = await f.bridge.connection();
  const pending = Array.from({ length: 4 }, () => post(connection).catch(() => undefined));
  await entered.promise;
  assert.equal((await post(connection)).status, 429);
  let closed = false;
  const closing = f.bridge.close().then(() => {
    closed = true;
  });
  await cancelled.promise;
  assert.equal(closed, false);
  assert.throws(
    () => f.bridge.connection(),
    (error) => error instanceof AppError && error.code === 'OV_GENERAL_MODEL_CLOSED',
  );
  cleanup.resolve();
  await closing;
  await Promise.all(pending);
  await f.bridge.close();
  await assert.rejects(post(connection));
});
test('client cancellation and close await an attachment save which has no cancellation API', async (t) => {
  const f = fixture(t);
  const entered = deferred(),
    save = deferred();
  const originalSave = f.attachments.saveImages;
  f.attachments.saveImages = async (images) => {
    entered.resolve();
    await save.promise;
    return originalSave(images);
  };
  const connection = await f.bridge.connection();
  const controller = new AbortController();
  const request = post(
    connection,
    {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }],
        },
      ],
    },
    controller.signal,
  ).catch(() => undefined);
  await entered.promise;
  controller.abort();
  let closed = false;
  const closing = f.bridge.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  save.resolve();
  await closing;
  await request;
  assert.equal(f.calls.length, 0);
});
test('oversized output, missing finish and provider errors return sanitized errors', async (t) => {
  const f = fixture(t);
  const connection = await f.bridge.connection();
  for (const stream of [
    async function* (): AsyncIterable<HostStreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'x'.repeat(8 * 1024 * 1024) };
    },
    async function* (): AsyncIterable<HostStreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'partial' };
    },
    async function* (): AsyncIterable<HostStreamChunk> {
      throw new Error('provider-secret');
    },
  ]) {
    f.llm.prepareCall = async (config) => ({ config, stream });
    const response = await post(connection);
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes('provider-secret'));
  }
});
test('optional Cordis lookup is used without reading injected service properties', async (t) => {
  const f = fixture(t);
  const ctx = {
    get: (name: string) => (name === 'llm' ? f.llm : f.attachments),
    get llm(): HostLlm {
      throw new Error('service field requires inject');
    },
    get attachments(): HostAttachments {
      throw new Error('service field requires inject');
    },
  };
  const bridge = new GeneralModelBridge(ctx);
  t.after(() => bridge.close());
  assert.equal((await bridge.catalog()).length, 4);
  assert.equal((await post(await bridge.connection())).status, 200);
});

test('body admission refuses excessive declared length, malformed JSON and non-JSON encoding', async (t) => {
  const f = fixture(t);
  const connection = await f.bridge.connection();
  const url = `${connection.apiBase}/chat/completions`;
  const headers = {
    authorization: `Bearer ${connection.apiKey}`,
    'content-type': 'application/json',
  };
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      url,
      { method: 'POST', headers: { ...headers, 'content-length': 64 * 1024 * 1024 + 1 } },
      (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      },
    );
    req.once('error', reject);
    req.end();
  });
  assert.equal(status, 413);
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{' })).status, 400);
  assert.equal(
    (
      await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'content-encoding': 'gzip' },
        body: '{}',
      })
    ).status,
    415,
  );
  assert.equal(f.calls.length, 0);
});
test('prepared exact-route vision capability rejects images before any attachment writes', async (t) => {
  const f = fixture(t);
  f.llm.prepareCall = async (config) => ({ config, inputModalities: ['text'], stream: answer });
  const response = await post(await f.bridge.connection(), {
    messages: [
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }],
      },
    ],
  });
  assert.equal(response.status, 400);
  assert.equal(f.images.length, 0);
  assert.equal(
    object(object(await response.json()).error).code,
    'OV_GENERAL_MODEL_VISION_UNSUPPORTED',
  );
});
test('tool schemas and tool-call stream blocks use the OpenAI response shape', async (t) => {
  const f = fixture(t);
  const id = brandString<Branded<'ToolCallId'>>('tool-call-1');
  f.llm.prepareCall = async (config) => ({
    config,
    async *stream(options) {
      f.calls.push(options);
      yield { type: 'tool-call-delta', index: 0, id, name: 'caption', argumentsDelta: '{' };
      const block = { type: 'tool-call', id, name: 'caption', arguments: '{"ok":true}' };
      yield { type: 'block-end', index: 0, block };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    },
  });
  const response = await post(await f.bridge.connection(), {
    tools: [
      {
        type: 'function',
        function: {
          name: 'caption',
          description: 'Extract caption',
          parameters: { type: 'object' },
        },
      },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls[0].tools, [
    { name: 'caption', description: 'Extract caption', parameters: { type: 'object' } },
  ]);
  const result = object(await response.json());
  assert.ok(Array.isArray(result.choices));
  const choice = object(result.choices[0]);
  assert.equal(choice.finish_reason, 'tool_calls');
  assert.deepEqual(object(choice.message).tool_calls, [
    { id, type: 'function', function: { name: 'caption', arguments: '{"ok":true}' } },
  ]);
});
