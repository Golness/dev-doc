import { dict, ensure, validValue, validTraceTarget } from '../../shared/skills';
import type { TraceRequest } from '../../shared/trace';

export type Evidence = { source: string; expected: string; evidence: string; service: string };
export type Verify = (
  input: TraceRequest,
  citation: Evidence,
  signal: AbortSignal,
) => Promise<boolean>;

async function bounded(response: Response) {
  const reader = response.body?.getReader();
  ensure(reader);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    ensure(response.ok);
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      ensure(size <= 512 * 1024);
      chunks.push(next.value);
    }
    return dict(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally {
    await reader.cancel();
  }
}

function agrees(expected: string, ...fields: unknown[]) {
  return (
    fields.includes(expected) && fields.every((value) => value === undefined || value === expected)
  );
}

function instant(value: unknown) {
  ensure(
    typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(
        value,
      ),
  );
  const date = value.slice(0, 10);
  const at = Date.parse(value);
  ensure(Number.isFinite(at) && new Date(date).toISOString().startsWith(date));
  return at;
}

/** Corroborate a proposed repair with the pinned read-only endpoint. Shell text is not proof. */
export function traceVerifier(values: Record<string, string>): Verify {
  return async (input, claim, signal) => {
    const key = 'AI_' + input.environment.toUpperCase() + '_ES_';
    const url = values[key + 'URL'],
      index = values[key + 'INDEX'];
    const username = values[key + 'USERNAME'],
      password = values[key + 'PASSWORD'];
    ensure(
      username &&
        password &&
        validValue(
          { label: 'ES', key, kind: 'value', scope: 'environment', type: 'url', required: true },
          url,
        ),
    );
    ensure(
      index &&
        validTraceTarget(key + 'INDEX', index, input.environment) &&
        validTraceTarget(key + 'URL', url, input.environment),
    );
    const target = new URL(url);
    target.pathname = target.pathname.replace(/\/$/, '') + '/' + index + '/_search';
    const response = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: {
        'content-type': 'application/json',
        authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
      },
      body: JSON.stringify({
        size: 128,
        track_total_hits: true,
        query: {
          bool: {
            should: [{ term: { traceId: input.traceId } }, { term: { 'trace.id': input.traceId } }],
            minimum_should_match: 1,
          },
        },
        _source: [
          'traceId',
          'trace.id',
          'environment',
          'service',
          '@timestamp',
          'message',
          'event',
          'source',
          'deployed',
          'complete',
        ],
      }),
    });
    const raw = await bounded(response);
    ensure(
      raw.timed_out === false &&
        (raw.terminated_early === undefined || raw.terminated_early === false) &&
        dict(raw._shards).failed === 0,
    );
    const hits = dict(raw.hits),
      total = dict(hits.total);
    ensure(
      Array.isArray(hits.hits) &&
        total.relation === 'eq' &&
        total.value === hits.hits.length &&
        hits.hits.length > 0 &&
        hits.hits.length <= 128,
    );
    let start = Infinity,
      end = -Infinity,
      matched = false,
      first = Infinity,
      last = -Infinity;
    const pattern = new RegExp('^' + index.replaceAll('.', '\\.').replaceAll('*', '.*') + '$');
    for (const row of hits.hits) {
      const record = dict(row),
        event = dict(record._source);
      ensure(
        typeof record._index === 'string' &&
          pattern.test(record._index) &&
          validTraceTarget(key + 'INDEX', record._index, input.environment),
      );
      const trace = event.trace === undefined ? undefined : dict(event.trace).id;
      const service =
        typeof event.service === 'string' ? { name: event.service } : dict(event.service);
      const at = instant(event['@timestamp']);
      ensure(
        agrees(input.traceId, event.traceId, trace) &&
          agrees(input.environment, event.environment, service.environment),
      );
      first = Math.min(first, at);
      last = Math.max(last, at);
      const action = typeof event.event === 'string' ? event.event : dict(event.event).type;
      if (service.name === claim.service) {
        ensure(agrees(input.head, event.deployed, service.version));
        if (action === 'start' || event.complete === true) start = Math.min(start, at);
        if (action === 'end' || event.complete === true) end = Math.max(end, at);
        if (
          (action === 'error' || action === 'exception') &&
          event.source === claim.source &&
          typeof event.message === 'string' &&
          event.message.trim().replaceAll(input.traceId, '[trace]') === claim.evidence.trim()
        )
          matched = true;
      }
    }
    return (
      matched &&
      first === start &&
      last === end &&
      start <= end &&
      end - start <= 86400000 &&
      (!input.time ||
        (Date.parse(input.time) >= start - 300000 && Date.parse(input.time) <= end + 300000))
    );
  };
}
