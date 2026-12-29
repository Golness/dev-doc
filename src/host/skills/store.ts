import { randomBytes, createHmac } from 'node:crypto';
import type { HostContext, RegisteredWorkspace } from '../contracts';
import { AppError } from '../../shared/errors';
import { settingsErrors } from '../../shared/errors/settings';
import { count, object, textValue } from '../../shared/agentValues';
import {
  dict,
  ensure,
  hashValue,
  modeValue,
  sourceValue,
  stringMap,
  type Source,
  type SkillMode,
} from '../../shared/skills';
import { hash } from './directory';

export type Request = (input: unknown, signal: AbortSignal) => Promise<unknown>;
export interface Profile {
  mode: SkillMode;
  values: Record<string, string>;
  refs: Record<string, string>;
  target: string;
  connection: string;
}
export interface State {
  source: Source;
  profiles: Record<string, Profile>;
}
export function profile(): Profile {
  return { mode: 'managed', values: {}, refs: {}, target: '', connection: '' };
}
export function conflict(): never {
  throw new AppError(settingsErrors.settingsConflict, 409);
}
export function parseStored(raw: unknown) {
  const reply = object(raw, 'kind revision document conflict');
  ensure(reply.kind === 'skillSettings' && typeof reply.conflict === 'boolean');
  if (reply.conflict) conflict();
  const revision = count(reply.revision);
  if (reply.document === null) {
    ensure(!revision);
    return { revision, state: undefined };
  }
  const data = object(JSON.parse(textValue(reply.document, 65536)), 'source profiles');
  const state: State = { source: sourceValue(data.source), profiles: {} };
  for (const [key, value] of Object.entries(dict(data.profiles))) {
    const p = object(value, 'mode values refs target connection');
    const refs = stringMap(p.refs);
    for (const v of Object.values(refs)) hashValue(v);
    state.profiles[hashValue(key)] = {
      mode: modeValue(p.mode),
      values: stringMap(p.values),
      refs,
      target: p.target === '' ? '' : hashValue(p.target),
      connection: p.connection === '' ? '' : hashValue(p.connection),
    };
  }
  return { revision, state };
}
export class SkillStore {
  private readonly retryKey = randomBytes(32);
  constructor(
    private request: Request,
    private vault: HostContext['credentials'],
  ) {}
  async read(
    w: RegisteredWorkspace,
    name: string,
    signal: AbortSignal,
    change?: { expected: number; state: State },
  ) {
    signal.throwIfAborted();
    const document = change && JSON.stringify(change.state);
    if (document) ensure(Buffer.byteLength(document) <= 65536);
    const result = parseStored(
      await this.request(
        {
          operation: 'skillSettings',
          id: w.id,
          workspace: w.path,
          name,
          update: change ? { expected: change.expected, document } : null,
        },
        signal,
      ),
    );
    signal.throwIfAborted();
    if (change)
      ensure(
        result.revision === change.expected + 1 &&
          result.state &&
          JSON.stringify(result.state) === document,
      );
    return result;
  }
  async credential(
    w: RegisteredWorkspace,
    scope: string,
    key: string,
    target: string,
    signal: AbortSignal,
    ref?: string,
    parts?: string[],
    revision?: number,
  ) {
    const vault = this.vault;
    if (!vault) throw new AppError(settingsErrors.settingsUnavailable, 503);
    const owner = hash(JSON.stringify([w.id, w.path, scope, key, target]));
    // Retries within this Host lifetime reconcile an uncertain write without replacing another record.
    const id =
      ref ??
      createHmac('sha256', this.retryKey)
        .update(JSON.stringify([owner, revision, parts]))
        .digest('hex');
    const record = 'dev-doc/skill-' + id;
    signal.throwIfAborted();
    if (parts && !(await vault.readRecord(record))) {
      try {
        await vault.modifyRecord(record, async (previous) => {
          signal.throwIfAborted();
          ensure(!previous && !ref);
          return {
            kind: 'grant',
            payload: { org: owner, project: key, token: JSON.stringify(parts) },
          };
        });
      } catch {
        signal.throwIfAborted();
      }
    }
    const current = await vault.readRecord(record);
    if (!current) throw new AppError(settingsErrors.settingsUnavailable, 503);
    const grant = dict(current);
    ensure(grant.kind === 'grant');
    const data = dict(grant.payload);
    signal.throwIfAborted();
    ensure(data.org === owner && data.project === key && typeof data.token === 'string');
    const parsed: unknown = JSON.parse(data.token);
    ensure(
      Array.isArray(parsed) &&
        parsed.length >= 1 &&
        parsed.length <= 2 &&
        parsed.every((part) => typeof part === 'string' && !part.includes('\0')) &&
        (!parts || data.token === JSON.stringify(parts)),
    );
    return { id, parts: parsed.map((p) => textValue(p, 4096)) };
  }
}
