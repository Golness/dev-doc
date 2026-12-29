import assert from 'node:assert/strict';
import test from 'node:test';
import { brandString } from '@deepseek-ai/dsh-brand';
import { errorText } from '../src/client/errors';
import { dictionaries } from '../src/client/locale';
import type { RegisteredWorkspace } from '../src/host/contracts';
import { agentOperation } from '../src/host/execution/supervisor';
import { AppError } from '../src/shared/errors';
import { parseProbeEvent } from '../src/shared/agentProbe';
import { serviceError } from '../src/shared/errors/ov';
import { publicFailure, responseError } from '../src/shared/errors/response';
import { defaultOpenViking, parseOpenVikingDraft } from '../src/shared/openviking';
import {
  defaultManagement,
  MAX_EMBEDDING_DIMENSION,
  MAX_OV_SECRET_BYTES,
  MAX_OV_URL_BYTES,
  MODEL_NAME_MAX_BYTES,
  modelCheckIds,
  parseManagement,
} from '../src/shared/openvikingManagement';
import { attachmentPart, identifier } from '../src/shared/yunxiao';
import {
  MAX_WORKSPACE_FIELD_BYTES,
  REQUEST_ID_HEADER,
  WORKER_IDENTITY_BYTES,
  WORKER_ROUTES,
} from '../src/shared/protocol';
import { readResponse } from '../src/shared/response';
import samples from './fixtures/worker-errors.json';

test('HTTP routes and stable Worker failures match the Rust samples', () => {
  assert.deepEqual(WORKER_ROUTES, samples.routes);
  assert.equal(REQUEST_ID_HEADER, samples.requestIdHeader);
  for (const error of samples.known) {
    const worker = responseError({ error }, 409, 'worker');
    const client = responseError({ error: worker.code }, worker.status, 'host');
    assert.equal(client.code, error);
    assert.equal(client.status, 409);
  }
  for (const value of samples.rejected) {
    const failure = responseError(value, 409, 'worker');
    assert.equal(failure.status, 502);
    assert.ok(['INVALID_RESPONSE', 'WORKER_UNKNOWN_ERROR'].includes(failure.code));
  }
  assert.equal(responseError({ error: 'FUTURE_ERROR' }, 400, 'host').code, 'OPERATION_FAILED');
  assert.equal(responseError({ error: 'FORBIDDEN' }, 403, 'worker').code, 'WORKER_UNKNOWN_ERROR');
  assert.equal(responseError({ error: 'FORBIDDEN' }, 403, 'host').code, 'FORBIDDEN');
});

test('Worker identity, model checks and byte budgets agree across the bridge', () => {
  assert.deepEqual(WORKER_IDENTITY_BYTES, samples.identityBytes);
  assert.equal(MAX_WORKSPACE_FIELD_BYTES, samples.workspaceFieldBytes);
  assert.deepEqual(modelCheckIds, samples.modelChecks);
  assert.deepEqual(
    {
      urlBytes: MAX_OV_URL_BYTES,
      secretBytes: MAX_OV_SECRET_BYTES,
      dimension: MAX_EMBEDDING_DIMENSION,
      modelNameBytes: MODEL_NAME_MAX_BYTES,
      root: defaultOpenViking.rootUri,
    },
    samples.openViking,
  );
});

test('OpenViking checks UTF-8 bytes before saving connection or model credentials', () => {
  const secret = '测'.repeat(1365) + 'a';
  const apiBase = 'https://a/' + '测'.repeat(679) + 'a';
  const model = { ...defaultManagement.embedding, apiBase };
  const config = { ...defaultManagement, embedding: model, embeddingApiKey: secret };
  assert.equal(parseManagement(config).embedding.apiBase, apiBase);
  assert.throws(
    () => parseManagement({ ...config, embedding: { ...model, apiBase: apiBase + 'a' } }),
    AppError,
  );
  assert.throws(() => parseManagement({ ...config, embeddingApiKey: secret + 'a' }), AppError);
  assert.throws(() => parseManagement({ ...config, mode: 'other' }), AppError);
  assert.throws(
    () => parseManagement({ ...config, vlm: { ...config.vlm, source: 'other' } }),
    AppError,
  );
  const remote = { ...defaultOpenViking, apiKey: secret };
  assert.equal(parseOpenVikingDraft(remote).apiKey, secret);
  assert.throws(() => parseOpenVikingDraft({ ...remote, apiKey: secret + 'a' }), AppError);
  assert.throws(() => parseOpenVikingDraft({ ...remote, baseUrl: apiBase }), AppError);
});

test('Yunxiao validates identifiers and restricts attachment extensions', () => {
  const id = 'a'.repeat(128);
  assert.equal(identifier(id), id);
  assert.throws(() => identifier(id + 'a'), AppError);
  assert.throws(() => identifier('a/b'), AppError);
  assert.equal(attachmentPart('pdf'), 'file:pdf');
  assert.equal(attachmentPart('../pdf'), 'file:bin');
});

test('UI and agent operation preserve the same rejection without using diagnostics', async () => {
  const workspace: RegisteredWorkspace = {
    id: brandString<RegisteredWorkspace['id']>('w'),
    path: 'root',
    title: 'w',
    sessionIds: [],
  };
  const worker = {
    agentJobs: () =>
      readResponse(Response.json({ error: 'AGENT_CONFLICT' }, { status: 409 }), 1024, 'worker'),
  };
  const command = {
    operation: 'cancelAgentJob',
    workspaceId: workspace.id,
    id: 'job',
    attempt: 1,
    key: 'k',
  } as const;
  await assert.rejects(
    agentOperation(worker, undefined, workspace, command, new AbortController().signal),
    (cause: unknown) => {
      assert.ok(cause instanceof AppError);
      assert.equal(cause.code, 'AGENT_CONFLICT');
      const client = responseError({ error: cause.code }, cause.status, 'host');
      assert.equal(client.code, cause.code);
      assert.equal(client.status, 409);
      assert.equal(
        errorText(client, (key) => key),
        'AGENT_CONFLICT',
      );
      assert.ok(dictionaries.zh.AGENT_CONFLICT && dictionaries.en.AGENT_CONFLICT);
      return true;
    },
  );
});

test('unregistered diagnostics never become public identifiers or localization keys', () => {
  const unknown = publicFailure(new AppError('unregistered diagnostic', 409), false);
  assert.equal(unknown.code, 'OPERATION_FAILED');
  assert.equal(unknown.status, 500);
  assert.equal(publicFailure(new Error('AGENT_PARENT'), true).code, 'REQUEST_ABORTED');
  assert.equal(serviceError('OV_AUTH'), 'OV_AUTH');
  assert.equal(serviceError('brand'), 'OV_INVALID_RESPONSE');
  assert.deepEqual(
    parseProbeEvent({ phase: 'failed', elapsedMs: 1, code: 'UNREGISTERED', detail: 'private' }),
    { phase: 'failed', elapsedMs: 1, code: 'FAILED' },
  );
});

test('malformed responses, unknown identifiers and transport failures remain distinguishable', async () => {
  for (const [body, code] of [
    ['{', 'INVALID_RESPONSE'],
    ['{"error":"FILE_CHANGED","stack":"private"}', 'INVALID_RESPONSE'],
    ['{"error":"FUTURE_ERROR"}', 'WORKER_UNKNOWN_ERROR'],
    ['{"error":"WORKER_CLOSED"}', 'WORKER_CLOSED'],
  ] as const) {
    await assert.rejects(
      readResponse(new Response(body, { status: 503 }), 1024, 'worker'),
      (cause: unknown) => {
        assert.ok(cause instanceof AppError);
        assert.equal(cause.code, code);
        assert.doesNotMatch(cause.message, /private|FUTURE/);
        return true;
      },
    );
  }
  await assert.rejects(
    readResponse(Response.json({ error: 'FILE_CHANGED' }, { status: 409 }), 3, 'worker'),
    /RESPONSE_TOO_LARGE/,
  );
});
