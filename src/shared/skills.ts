import { AppError } from './errors';
import { agentErrors } from './errors/agent';
import { count, object, textValue } from './agentValues';
import { validSkill } from './prompts';

export type Source = 'local' | 'bundled';
export type SkillMode = 'managed' | 'compat';
export interface Variable {
  key: string;
  label: string;
  scope: 'workspace' | 'environment';
  kind: 'value' | 'credential';
  type:
    | 'string'
    | 'path'
    | 'url'
    | 'integer'
    | 'enum'
    | 'boolean'
    | 'api-key'
    | 'username-password';
  required?: boolean;
  locked?: boolean;
  default?: string | number | boolean;
  options?: string[];
  minimum?: number;
  maximum?: number;
  bindings?: { username: string; password: string };
}
export interface Declaration {
  schemaVersion: 1;
  environments?: string[];
  variables: Variable[];
}
export const unavailable = (): never => {
  throw new AppError(agentErrors.skillUnavailable, 409);
};
export function ensure(condition: unknown): asserts condition {
  if (!condition) unavailable();
}
export function dict(v: unknown): Record<string, unknown> {
  ensure(
    v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.getPrototypeOf(v) === Object.prototype,
  );
  return v as Record<string, unknown>;
}
function closed(v: unknown, keys: string[]) {
  const o = dict(v);
  ensure(Object.keys(o).every((k) => keys.includes(k)));
  return o;
}
const validKey = (k: string) =>
  /^[A-Z][A-Z0-9_]{0,127}$/.test(k) &&
  !/^(?:PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|DEVDOC_.*|OPENAI_.*|ANTHROPIC_.*|XDG_.*|SSH_.*|AWS_.*|GOOGLE_.*|JAVA_.*|RUBY.*|PERL.*|WINDIR|COMSPEC|SYSTEMROOT|PATHEXT|TEMP|TMP|SHELL|BASH_ENV|ENV|IFS|ZDOTDIR|PSMODULEPATH|GIT_.*|NPM_.*|NODE_.*|PYTHON.*|LD_.*|DYLD_.*|DSH_.*|CODEX_.*|CLAUDE_.*|SSL_.*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/.test(
    k,
  );
export const expandKey = (key: string, env: string) => key.replace('{ENV}', env);
export const variableKeys = (v: Variable, env: string) =>
  (v.bindings ? [v.bindings.username, v.bindings.password] : [v.key]).map((k) => expandKey(k, env));
export function validValue(v: Variable, value: string) {
  if (!value) return !v.required;
  if (!value.trim() || new TextEncoder().encode(value).length > 4096 || /[\0\r\n]/.test(value))
    return false;
  switch (v.type) {
    case 'url':
      try {
        const u = new URL(value);
        return (
          (u.protocol === 'https:' ||
            (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash
        );
      } catch {
        return false;
      }
    case 'path':
      return (
        !/^(?:[\\/]|[A-Za-z]:)/.test(value) &&
        value.split(/[\\/]/).every((p) => p && p !== '.' && p !== '..' && !/[:*?"<>|]/.test(p))
      );
    case 'enum':
      return !!v.options?.includes(value);
    case 'integer':
      return (
        /^-?(0|[1-9]\d*)$/.test(value) &&
        Number(value) >= (v.minimum ?? 0) &&
        Number(value) <= (v.maximum ?? 0)
      );
    case 'boolean':
      return value === 'true' || value === 'false';
    case 'string':
      return true;
    default:
      return false;
  }
}
export function sameEndpoint(left: string | undefined, right: string | undefined) {
  if (left === right) return true;
  return (
    !!left &&
    !!right &&
    URL.canParse(left) &&
    URL.canParse(right) &&
    new URL(left).href === new URL(right).href
  );
}

export function validTraceTarget(key: string, value: string, env: string) {
  if (key.endsWith('_DMS_REGION')) return /^[a-z][a-z0-9-]{1,63}$/.test(value);
  let target = value;
  if (key.endsWith('_ES_URL')) {
    try {
      const url = new URL(value);
      target = url.hostname + '/' + decodeURIComponent(url.pathname);
    } catch {
      return false;
    }
  } else if (key.endsWith('_ES_INDEX')) {
    if (!/^[a-z0-9][a-z0-9._-]{0,126}\*?$/.test(value)) return false;
  } else return true;
  const parts = target.toLowerCase().split(/[^a-z0-9]+/);
  return !['dev', 'test', 'pre', 'prod'].some((e) => e !== env.toLowerCase() && parts.includes(e));
}

function strings(value: unknown) {
  ensure(
    Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 64 &&
      new Set(value).size === value.length,
  );
  return value.map((x) => textValue(x, 256));
}
const fields = ['label', 'key', 'type', 'kind', 'scope', 'required', 'locked'];
export function declaration(raw: unknown): Declaration {
  const o = closed(raw, ['schemaVersion', 'environments', 'variables']);
  ensure(o.schemaVersion === 1 && Array.isArray(o.variables) && o.variables.length <= 64);
  const envs = o.environments === undefined ? undefined : strings(o.environments);
  ensure(!envs || envs.every((e) => validKey(e) && e.length <= 24));
  const used = new Set<string>();
  const variables = o.variables.map((item) => {
    const v = dict(item),
      key = textValue(v.key, 128),
      kind = v.kind,
      scope = v.scope,
      type = textValue(v.type);
    textValue(v.label, 160);
    ensure(
      (scope === 'workspace' || (scope === 'environment' && envs)) &&
        (kind === 'value' || kind === 'credential'),
    );
    for (const k of ['required', 'locked']) ensure(!(k in v) || typeof v[k] === 'boolean');
    const names = [key];
    if (kind === 'credential') {
      ensure(type === 'username-password' || type === 'api-key');
      closed(v, type === 'api-key' ? fields : [...fields, 'bindings']);
      if (type === 'username-password') {
        const pair = object(v.bindings, 'username password');
        names.push(textValue(pair.username, 128), textValue(pair.password, 128));
        if (key === 'ES_AUTH')
          ensure(
            pair.username === 'AI_{ENV}_ES_USERNAME' && pair.password === 'AI_{ENV}_ES_PASSWORD',
          );
      }
    } else {
      ensure(['string', 'url', 'path', 'integer', 'enum', 'boolean'].includes(type));
      closed(v, [
        ...fields,
        'default',
        ...(type === 'enum' ? ['options'] : type === 'integer' ? ['minimum', 'maximum'] : []),
      ]);
      if (type === 'integer')
        ensure(
          typeof v.minimum === 'number' &&
            typeof v.maximum === 'number' &&
            Number.isSafeInteger(v.minimum) &&
            Number.isSafeInteger(v.maximum) &&
            v.minimum <= v.maximum,
        );
      if (type === 'enum') strings(v.options);
      if ('default' in v)
        ensure(
          typeof v.default ===
            (type === 'integer' ? 'number' : type === 'boolean' ? 'boolean' : 'string') &&
            validValue(item, String(v.default)),
        );
    }
    for (const template of names) {
      const expand = template.includes('{ENV}');
      ensure(!expand || scope === 'environment');
      for (const e of expand ? (envs ?? []) : ['']) {
        const k = expandKey(template, e);
        ensure(validKey(k) && !used.has(k));
        if (kind === 'value')
          ensure(
            !/(?:^|_)(?:USERNAME|PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|ES_AUTH|PRIVATE_KEY|ACCESS_KEY)(?:_|$)/.test(
              k,
            ),
          );
        used.add(k);
      }
    }
    return item as Variable;
  });
  return { schemaVersion: 1, ...(envs && { environments: envs }), variables };
}
export function checkDeclaration(name: string, raw: unknown) {
  const d = declaration(raw);
  for (const v of d.variables) {
    for (const key of [v.key, ...variableKeys(v, 'TEST')]) {
      if (/^AI_(?:[A-Z]+_(?:ES_|DMS_)|PROJECTS_DIR|TRACE_DIAGNOSE_OUTPUT_DIR)/.test(key))
        ensure(name === 'trace-diagnose');
      if (key === 'AI_DEVELOPMENT_STANDARDS_CONFIG' || key === 'AI_OPENVIKING_API_KEY')
        ensure(name === 'development-standards');
    }
  }
  if (name === 'trace-diagnose') {
    ensure(d.environments?.join(',') === 'DEV,TEST,PRE,PROD');
    const keys = [
      'AI_{ENV}_ES_URL',
      'AI_{ENV}_ES_INDEX',
      'AI_{ENV}_DMS_REGION',
      'AI_PROJECTS_DIR',
      'AI_TRACE_DIAGNOSE_OUTPUT_DIR',
      'ES_AUTH',
    ];
    ensure(
      d.variables.length === keys.length &&
        keys.every((k, i) =>
          d.variables.some(
            (v) =>
              v.key === k &&
              v.scope === 'environment' &&
              v.type === ['url', 'string', 'string', 'path', 'path', 'username-password'][i] &&
              !!v.required === [0, 1, 5].includes(i) &&
              !!v.locked === (i === 4) &&
              !('default' in v),
          ),
        ),
    );
  }
  if (name === 'development-standards')
    ensure(
      !d.environments &&
        d.variables.length === 2 &&
        d.variables.every((v) => v.scope === 'workspace' && !v.required && !('default' in v)) &&
        d.variables.some(
          (v) => v.key === 'AI_DEVELOPMENT_STANDARDS_CONFIG' && v.type === 'path' && !v.locked,
        ) &&
        d.variables.some(
          (v) => v.key === 'AI_OPENVIKING_API_KEY' && v.type === 'api-key' && v.locked,
        ),
    );
  return d;
}
export function stringMap(raw: unknown, max = 4096) {
  const values: Record<string, string> = {};
  const data = dict(raw);
  ensure(Object.keys(data).length <= 64);
  for (const [key, val] of Object.entries(data)) {
    ensure(
      validKey(key) &&
        typeof val === 'string' &&
        new TextEncoder().encode(val).length <= max &&
        !val.includes('\0'),
    );
    values[key] = val;
  }
  return values;
}
export type SecretChange =
  | { action: 'clear' }
  | { action: 'share'; from: string }
  | { action: 'replace'; parts: string[] };
export interface Edit {
  name: string;
  source: Source;
  revision: number;
  digest: string;
  binding: string;
  environment: string;
  mode: SkillMode;
  values: Record<string, string>;
  secrets: Record<string, SecretChange>;
}
export type SkillAction =
  | { action: 'list' }
  | { action: 'read'; name: string; source: Source; environment: string }
  | { action: 'save' | 'test' | 'select'; edit: Edit };
export type SkillCommand = {
  operation: 'skillSettings';
  workspaceId: string;
  request: SkillAction;
};
export function sourceValue(v: unknown) {
  ensure(v === 'bundled' || v === 'local');
  return v;
}
export function hashValue(v: unknown) {
  ensure(typeof v === 'string' && /^[0-9a-f]{64}$/.test(v));
  return v;
}
export function modeValue(v: unknown) {
  ensure(v === 'managed' || v === 'compat');
  return v;
}
export function skillAction(input: unknown): SkillAction {
  const action = dict(input).action;
  if (action === 'list') {
    object(input, 'action');
    return { action };
  }
  if (action === 'read') {
    const v = object(input, 'action name source environment');
    ensure(validSkill(v.name) && typeof v.environment === 'string' && v.environment.length <= 24);
    return { action, name: v.name, source: sourceValue(v.source), environment: v.environment };
  }
  ensure(action === 'save' || action === 'test' || action === 'select');
  const v = object(
    object(input, 'action edit').edit,
    'name source revision digest binding environment mode values secrets',
  );
  ensure(validSkill(v.name) && typeof v.environment === 'string' && v.environment.length <= 24);
  const secrets: Record<string, SecretChange> = {};
  for (const [key, x] of Object.entries(dict(v.secrets))) {
    ensure(validKey(key));
    if (dict(x).action === 'share') {
      const { from } = object(x, 'action from');
      ensure(
        key === 'ES_AUTH' && typeof from === 'string' && ['DEV', 'TEST', 'PRE'].includes(from),
      );
      secrets[key] = { action: 'share', from };
      continue;
    }
    if (dict(x).action === 'clear') {
      object(x, 'action');
      secrets[key] = { action: 'clear' };
      continue;
    }
    const { action: op, parts } = object(x, 'action parts');
    ensure(op === 'replace' && Array.isArray(parts) && parts.length >= 1 && parts.length <= 2);
    secrets[key] = {
      action: op,
      parts: parts.map((p) => {
        const value = textValue(p, 4096);
        ensure(!value.includes('\0'));
        return value;
      }),
    };
  }
  return {
    action,
    edit: {
      name: v.name,
      source: sourceValue(v.source),
      revision: count(v.revision),
      digest: hashValue(v.digest),
      binding: hashValue(v.binding),
      environment: v.environment,
      mode: modeValue(v.mode),
      values: stringMap(v.values),
      secrets,
    },
  };
}
export type SkillItem = { name: string; source: Source; available: Source[]; healthy: boolean };
export type Preparation = {
  path: string;
  method: 'name' | 'shared' | 'copy' | 'native';
  revision: number;
  outcome: 'prepared' | 'completed' | 'failed' | 'cancelled';
};
export interface Detail {
  reusable: Record<string, string>;
  version: string;
  path: string;
  latest: Preparation | null;
  name: string;
  source: Source;
  digest: string;
  binding: string;
  revision: number;
  environment: string;
  mode: SkillMode;
  selected: Source;
  files: string[];
  content: string;
  schema: Declaration | null;
  values: Record<string, string>;
  configured: string[];
  project: string;
  connection: string;
  mismatch: boolean;
  checked: boolean;
}
export function parseSkillList(v: unknown): SkillItem[] {
  ensure(Array.isArray(v) && v.length <= 4096);
  const seen = new Set<string>();
  return v.map((raw) => {
    const o = object(raw, 'name source available healthy');
    ensure(validSkill(o.name) && typeof o.healthy === 'boolean' && Array.isArray(o.available));
    const source = sourceValue(o.source),
      available = o.available.map(sourceValue);
    ensure(
      !seen.has(o.name) &&
        available.length > 0 &&
        new Set(available).size === available.length &&
        (!o.healthy || available.includes(source)),
    );
    seen.add(o.name);
    return {
      name: o.name,
      source,
      available,
      healthy: o.healthy,
    };
  });
}
export function parseSkillDetail(v: unknown): Detail {
  const o = object(
    v,
    'name source digest binding revision environment mode selected files content schema values configured project connection mismatch checked reusable version path latest',
  );
  ensure(
    validSkill(o.name) &&
      typeof o.environment === 'string' &&
      typeof o.project === 'string' &&
      typeof o.connection === 'string' &&
      typeof o.mismatch === 'boolean' &&
      typeof o.checked === 'boolean',
  );
  ensure(
    Array.isArray(o.files) &&
      Array.isArray(o.configured) &&
      o.files.length <= 512 &&
      o.configured.length <= 64,
  );
  const schema = o.schema === null ? null : checkDeclaration(o.name, o.schema);
  const environment = o.environment;
  ensure(schema?.environments?.includes(environment) ?? !environment);
  const configured = o.configured.map((x) => textValue(x, 128));
  ensure(
    new Set(configured).size === configured.length &&
      configured.every((k) =>
        schema?.variables.some(
          (x) => x.kind === 'credential' && expandKey(x.key, environment) === k,
        ),
      ),
  );
  const reusable = stringMap(o.reusable);
  for (const [from, address] of Object.entries(reusable)) {
    ensure(
      o.name === 'trace-diagnose' &&
        environment !== 'PROD' &&
        from !== environment &&
        ['DEV', 'TEST', 'PRE'].includes(from) &&
        validValue(
          {
            key: 'ES_URL',
            type: 'url',
            label: 'ES',
            kind: 'value',
            scope: 'environment',
            required: true,
          },
          address,
        ),
    );
  }
  ensure(o.mode !== 'compat' || o.name === 'trace-diagnose');
  const values = stringMap(o.values);
  for (const k of Object.keys(values))
    ensure(
      schema?.variables.some(
        (x) => x.kind === 'value' && !x.locked && expandKey(x.key, environment) === k,
      ),
    );
  let latest: Preparation | null = null;
  if (o.latest !== null) {
    const { method, outcome, revision, path } = object(o.latest, 'method outcome revision path');
    ensure(
      (method === 'native' || method === 'copy' || method === 'shared' || method === 'name') &&
        (outcome === 'prepared' ||
          outcome === 'completed' ||
          outcome === 'cancelled' ||
          outcome === 'failed'),
    );
    latest = { method, outcome, revision: count(revision), path: textValue(path, 4096) };
  }
  ensure(typeof o.version === 'string');
  return {
    reusable,
    version: o.version,
    path: textValue(o.path, 4096),
    latest,
    name: o.name,
    source: sourceValue(o.source),
    digest: hashValue(o.digest),
    binding: hashValue(o.binding),
    revision: count(o.revision),
    environment: o.environment,
    mode: modeValue(o.mode),
    selected: sourceValue(o.selected),
    files: o.files.map((x) => textValue(x, 4096)),
    content: textValue(o.content, 200000),
    schema,
    values,
    configured,
    project: o.project,
    connection: o.connection,
    mismatch: o.mismatch,
    checked: o.checked,
  };
}

/** Keep a late or misrouted detail from acknowledging another draft. */
export function parseSkillReply(input: Exclude<SkillAction, { action: 'list' }>, raw: unknown) {
  const detail = parseSkillDetail(raw);
  const target = input.action === 'read' ? input : input.edit;
  ensure(
    detail.name === target.name &&
      detail.source === target.source &&
      (!target.environment || detail.environment === target.environment) &&
      detail.checked === (input.action === 'test'),
  );
  if (input.action !== 'read') {
    ensure(
      detail.digest === input.edit.digest &&
        detail.binding === input.edit.binding &&
        detail.environment === input.edit.environment &&
        detail.revision === input.edit.revision + (input.action === 'test' ? 0 : 1) &&
        detail.selected === input.edit.source,
    );
  }
  return detail;
}
