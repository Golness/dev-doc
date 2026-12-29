import { version } from '../../../package.json';
import type { Preparation } from '../../shared/skills';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { parseEnv } from 'node:util';
import {
  ensure,
  dict,
  expandKey,
  variableKeys,
  validValue,
  validTraceTarget,
  sameEndpoint,
  type SkillAction,
  type Detail,
  type SkillItem,
  type Source,
  type Edit,
} from '../../shared/skills';
import {
  hash,
  builtin,
  bundledNames,
  contained,
  inspectDirectory,
  providerName,
  type Directory,
  type SkillSummary,
} from './directory';
import { validSkill } from '../../shared/prompts';
import { conflict, profile, SkillStore, type State, type Profile } from './store';
import type { RegisteredWorkspace } from '../contracts';
import type { SkillSetup } from './task';

type Connection = { baseUrl: string; account: string; user: string };
type Discover = (cwd: string, signal: AbortSignal) => Promise<readonly SkillSummary[]>;
const configKey = 'AI_DEVELOPMENT_STANDARDS_CONFIG';
const apiKey = 'AI_OPENVIKING_API_KEY';
const urlKey = 'AI_{ENV}_ES_URL';
const standards = 'development-standards';
const trace = 'trace-diagnose';
async function configFile(root: string, path: string, signal: AbortSignal, optional = false) {
  const full = resolve(root, path);
  ensure(contained(root, full));
  try {
    const stat = await lstat(full);
    ensure(
      stat.isFile() && stat.size <= 65536 && contained(await realpath(root), await realpath(full)),
    );
    return await readFile(full, { encoding: 'utf8', signal });
  } catch (e) {
    if (optional && e instanceof Error && 'code' in e && e.code === 'ENOENT') return '';
    throw e;
  }
}
async function projectId(root: string, signal: AbortSignal) {
  const text = await configFile(root, 'AGENTS.md', signal, true);
  const ids = [
    ...text
      .replace(/<!--[\s\S]*?-->|^```[\s\S]*?^```|^~~~[\s\S]*?^~~~/gm, '')
      .matchAll(/^standards-project:[ \t]*([^\r\n]*)/gm),
  ];
  const id = ids[0]?.[1].trim();
  return ids.length === 1 && id && /^[a-zA-Z0-9_-]+$/.test(id) ? id : '';
}
function target(connection: Connection | undefined) {
  return connection
    ? hash(JSON.stringify([new URL(connection.baseUrl).href, connection.account, connection.user]))
    : '';
}
async function localEnv(root: string, signal: AbortSignal) {
  const file = parseEnv(await configFile(root, '.env', signal, true));
  return Object.assign((k: string) => (Object.hasOwn(file, k) ? file[k] : process.env[k]), {
    inFile: (k: string) => Object.hasOwn(file, k),
  });
}
function standardsEndpoint(url: string) {
  const parsed = new URL(url);
  // Only the saved connection is used for execution. The script's loopback alias is metadata.
  if (parsed.hostname === 'localhost') parsed.hostname = '127.0.0.1';
  return parsed.href;
}
async function standardsConfig(
  w: RegisteredWorkspace,
  p: Profile,
  c: Connection | undefined,
  signal: AbortSignal,
  trustedFile: string | undefined,
) {
  const path = p.values[configKey];
  if (!path) return;
  ensure(c && p.connection === target(c));
  const env = await localEnv(w.path, signal);
  const file = path === '@env' ? env(configKey) : path;
  ensure(file);
  const full = resolve(w.path, file);
  let root = w.path;
  if (!contained(root, full)) {
    ensure(
      path === '@env' &&
        trustedFile &&
        isAbsolute(file) &&
        isAbsolute(trustedFile) &&
        full === resolve(trustedFile),
    );
    root = dirname(full);
  }
  const data = dict(JSON.parse(await configFile(root, full, signal)));
  ensure(
    typeof data.repo === 'string' &&
      data.repo.trim() &&
      data.account === c.account &&
      data.user === c.user,
  );
  const url = String(data.url ?? 'http://localhost:1933');
  ensure(standardsEndpoint(url) === standardsEndpoint(c.baseUrl));
  const repo = await realpath(resolve(dirname(full), data.repo));
  ensure((await lstat(repo)).isDirectory());
  return { config: { url: c.baseUrl, account: c.account, user: c.user, repo }, key: env(apiKey) };
}
function validate(item: Directory, env: string, p: Profile, complete: boolean) {
  const variables = item.declaration?.variables ?? [];
  const keys = new Set<string>();
  for (const v of variables) {
    const k = expandKey(v.key, env);
    keys.add(k);
    if (v.kind === 'credential') {
      ensure(!(k in p.values) && (!v.locked || !(k in p.refs)));
      if (complete && v.required) ensure(p.refs[k]);
      continue;
    }
    ensure(!(k in p.refs) && (!v.locked || !(k in p.values)));
    const value = p.values[k] ?? String(v.default ?? '');
    if (!v.locked && (complete || value !== '' || k in p.values)) ensure(validValue(v, value));
    if (item.name === trace && value) ensure(validTraceTarget(k, value, env));
  }
  ensure(
    Object.keys(p.values)
      .concat(Object.keys(p.refs))
      .every((k) => keys.has(k)),
  );
}
export class SkillManager {
  private readonly recent = new Map<string, Preparation>();
  private preferred(name: string, local: Map<string, SkillSummary>): Source {
    return local.has(name) && (!bundledNames.includes(name) || this.legacy.has(name))
      ? 'local'
      : 'bundled';
  }
  constructor(
    private store: SkillStore,
    private discover: Discover,
    private connection: (signal: AbortSignal) => Promise<Connection | undefined>,
    private legacy: ReadonlySet<string> = new Set(),
    private trustedFile: () => string | undefined = () => undefined,
  ) {}
  private async candidates(w: RegisteredWorkspace, s: AbortSignal) {
    const local = new Map<string, SkillSummary>();
    const ambiguous = new Set<string>();
    for (const x of await this.discover(w.path, s)) {
      if (
        x.provider === providerName ||
        !x.invocation.userInvocable ||
        !validSkill(x.name) ||
        !x.path ||
        !isAbsolute(x.path)
      )
        continue;
      if (local.has(x.name)) ambiguous.add(x.name);
      local.set(x.name, x);
    }
    for (const name of ambiguous) local.delete(name);
    return local;
  }
  private async localRoot(entry?: SkillSummary) {
    ensure(entry?.path && (await lstat(entry.path)).isFile());
    const base = dirname(entry.path);
    ensure((await lstat(base)).isDirectory());
    const root = await realpath(base);
    ensure(
      (await realpath(entry.path)) === join(root, 'SKILL.md') &&
        (!entry.resourceBase ||
          (entry.resourceBase.kind === 'directory' &&
            isAbsolute(entry.resourceBase.path) &&
            (await realpath(entry.resourceBase.path)) === root)),
    );
    return root;
  }
  private async directory(
    name: string,
    source: Source,
    local: Map<string, SkillSummary>,
    signal: AbortSignal,
  ) {
    if (source === 'bundled') return builtin(name, signal);
    const root = await this.localRoot(local.get(name));
    return inspectDirectory(root, name, signal, 'local');
  }
  private readonly saves = new Set<string>();
  async action(
    w: RegisteredWorkspace,
    req: SkillAction,
    signal: AbortSignal,
  ): Promise<SkillItem[] | Detail> {
    if (req.action === 'save' || req.action === 'select') {
      const id = JSON.stringify([w.id, w.path, req.edit.name]);
      if (this.saves.has(id)) conflict();
      this.saves.add(id);
      try {
        return await this.apply(w, req, signal);
      } finally {
        this.saves.delete(id);
      }
    }
    return this.apply(w, req, signal);
  }
  async list(w: RegisteredWorkspace, signal: AbortSignal) {
    const local = await this.candidates(w, signal);
    const items: SkillItem[] = [];
    for (const name of new Set([...bundledNames, ...local.keys()])) {
      signal.throwIfAborted();
      const available: Source[] = [];
      if (bundledNames.includes(name)) available.push('bundled');
      if (local.has(name)) available.push('local');
      const { state } = bundledNames.includes(name)
        ? await this.store.read(w, name, signal)
        : { state: undefined };
      const source = state?.source ?? this.preferred(name, local);
      let healthy = available.includes(source);
      if (healthy)
        try {
          if (source === 'bundled') await builtin(name, signal);
          else await this.localRoot(local.get(name));
        } catch {
          signal.throwIfAborted();
          healthy = false;
        }
      items.push({ name, source, available, healthy });
    }
    return items;
  }

  private async apply(
    w: RegisteredWorkspace,
    req: SkillAction,
    signal: AbortSignal,
  ): Promise<SkillItem[] | Detail> {
    if (req.action === 'list') return this.list(w, signal);
    const data = req.action === 'read' ? req : req.edit;
    const { name, source } = data;
    const local =
      source === 'local' || this.legacy.has(name)
        ? await this.candidates(w, signal)
        : new Map<string, SkillSummary>();
    const dir = await this.directory(name, source, local, signal);
    const before = await this.store.read(w, name, signal);
    let revision = before.revision;
    const state: State = before.state ?? { source: this.preferred(name, local), profiles: {} };
    const env = data.environment || dir.declaration?.environments?.[0] || '';
    ensure(dir.declaration?.environments?.includes(env) ?? !env);
    const scope = this.scope(dir, env);
    const reusable: Record<string, string> = {};
    if (name === trace && env !== 'PROD')
      for (const from of ['DEV', 'TEST', 'PRE']) {
        if (env === from) continue;
        const other = state.profiles[this.scope(dir, from)];
        if (other?.mode === 'managed' && other.refs.ES_AUTH && other.target)
          reusable[from] = other.values[expandKey(urlKey, from)];
      }
    let p = state.profiles[scope] ?? profile();
    for (const key of Object.keys(p.values))
      ensure(
        dir.declaration?.variables.some(
          (v) => v.kind === 'value' && !v.locked && expandKey(v.key, env) === key,
        ),
      );
    let c: Connection | undefined,
      project = '';
    if (name === standards)
      try {
        project = await projectId(w.path, signal);
        c = await this.connection(signal);
      } catch {
        signal.throwIfAborted();
      }
    // A matching file digest alone cannot identify the workspace, local root, or library identity.
    const binding = hash(JSON.stringify([this.activity(w, scope), target(c), project]));
    if (req.action !== 'read') {
      ensure(data.environment === env);
      if (
        revision !== req.edit.revision ||
        dir.digest !== req.edit.digest ||
        binding !== req.edit.binding
      )
        conflict();
      if (req.action === 'select') {
        state.source = source;
      } else {
        ensure(state.source === source);
        const sharing = req.edit.secrets.ES_AUTH;
        let shared;
        if (sharing?.action === 'share') {
          ensure(
            name === trace &&
              env !== 'PROD' &&
              reusable[sharing.from] &&
              req.edit.mode === 'managed',
          );
          shared = state.profiles[this.scope(dir, sharing.from)];
        }
        p = await this.edit(
          w,
          dir,
          req.edit,
          p,
          this.credentialsScope(dir, env),
          c,
          signal,
          req.action === 'test',
          shared,
        );
        state.profiles[scope] = p;
        if (req.action === 'test') {
          if (name === standards) ensure(c && project);
          if (p.mode === 'compat') await this.compat(w, dir, env, signal);
        }
      }
      if (req.action !== 'test') {
        const pinned = await this.directory(
          name,
          source,
          source === 'local' ? await this.candidates(w, signal) : local,
          signal,
        );
        if (
          pinned.root !== dir.root ||
          pinned.digest !== dir.digest ||
          (name === standards &&
            p.values[configKey] &&
            (p.connection !== target(await this.connection(signal)) ||
              project !== (await projectId(w.path, signal))))
        )
          conflict();
        const saved = await this.store.read(w, name, signal, { expected: revision, state });
        revision = saved.revision;
      }
    }
    let mismatch = !!p.connection && p.connection !== target(c);
    const configured = mismatch ? [] : Object.keys(p.refs);
    if (name === standards && !mismatch && p.values[configKey] && !configured.includes(apiKey)) {
      try {
        if ((await standardsConfig(w, p, c, signal, this.trustedFile()))?.key)
          configured.push(apiKey);
      } catch {
        signal.throwIfAborted();
        mismatch = true;
      }
    }
    return {
      name,
      source,
      version: source === 'bundled' ? version : '',
      path: dir.root,
      reusable,
      latest: this.recent.get(this.activity(w, scope)) ?? null,
      selected: state.source,
      revision,
      digest: dir.digest,
      binding,
      environment: env,
      mode: p.mode,
      values: p.values,
      configured,
      project,
      connection: c ? [c.baseUrl, c.account, c.user].join(' · ') : '',
      mismatch,
      checked: req.action === 'test',
      files: dir.files.map((f) => f.path),
      content: dir.content,
      schema: dir.declaration ?? null,
    };
  }
  private activity(w: RegisteredWorkspace, scope: string) {
    return hash(JSON.stringify([w.id, w.path, scope]));
  }
  private credentialsScope(dir: Directory, env: string) {
    return this.scope(
      dir,
      dir.name === trace && ['DEV', 'TEST', 'PRE'].includes(env) ? 'NONPROD' : env,
    );
  }
  private scope(dir: Directory, env: string) {
    return hash(
      JSON.stringify([
        dir.name,
        dir.source,
        dir.source === 'local' ? dir.root : '',
        dir.digest,
        env,
      ]),
    );
  }
  private async edit(
    w: RegisteredWorkspace,
    dir: Directory,
    edit: Edit,
    old: Profile,
    scope: string,
    c: Connection | undefined,
    signal: AbortSignal,
    test: boolean,
    shared?: Profile,
  ) {
    const { environment: env, mode, values, secrets } = edit;
    ensure(dir.declaration && (dir.declaration.environments?.includes(env) ?? env === ''));
    const p = { ...old, mode, refs: { ...old.refs } };
    if (mode === 'compat') {
      ensure(dir.name === trace && !Object.keys(secrets).length);
      return p;
    }
    p.values = values;
    const endpoint = values[expandKey(urlKey, env)];
    validate(dir, env, p, false);
    const targetUrls = dir.declaration.variables
      .filter((v) => v.type === 'url')
      .map((v) => values[expandKey(v.key, env)] ?? String(v.default ?? ''))
      .map((value) => (value ? new URL(value).href : ''));
    const destination =
      dir.name === trace
        ? endpoint
          ? hash(new URL(endpoint).href)
          : ''
        : targetUrls.length
          ? hash(JSON.stringify(targetUrls))
          : '';
    if (old.target !== destination) ensure(Object.keys(old.refs).every((k) => secrets[k]));
    p.target = destination;
    if (dir.name === standards) {
      if (!values[configKey]) {
        p.connection = '';
        p.refs = {};
      } else {
        p.connection = target(c);
        await standardsConfig(w, p, c, signal, this.trustedFile());
      }
    }
    for (const [k, intent] of Object.entries(secrets)) {
      const v = dir.declaration.variables.find(
        (x) => x.kind === 'credential' && expandKey(x.key, env) === k,
      );
      ensure(v && !v.locked);
      if (intent.action === 'clear') delete p.refs[k];
      else if (intent.action === 'share') {
        ensure(shared && k === 'ES_AUTH' && destination === shared.target && shared.refs[k]);
        p.refs[k] = shared.refs[k];
      } else {
        ensure(
          (dir.name !== trace || destination) &&
            intent.parts.length === variableKeys(v, env).length,
        );
        p.refs[k] = hash(JSON.stringify([scope, k]));
      }
    }
    validate(dir, env, p, test);
    for (const [k, id] of Object.entries(p.refs)) {
      if (secrets[k]?.action === 'replace') continue;
      const variable = dir.declaration.variables.find(
        (v) => v.kind === 'credential' && expandKey(v.key, env) === k,
      );
      ensure(variable);
      const { parts } = await this.store.credential(w, scope, k, p.target, signal, id);
      ensure(parts.length === variableKeys(variable, env).length);
    }
    if (!test)
      for (const [k, intent] of Object.entries(secrets)) {
        if (intent.action === 'replace')
          p.refs[k] = (
            await this.store.credential(
              w,
              scope,
              k,
              p.target,
              signal,
              undefined,
              intent.parts,
              edit.revision,
            )
          ).id;
      }
    return p;
  }
  private async compat(w: RegisteredWorkspace, dir: Directory, env: string, signal: AbortSignal) {
    const read = await localEnv(w.path, signal);
    const values: Record<string, string> = {};
    for (const v of dir.declaration?.variables ?? []) {
      if (v.locked) continue;
      const keys = variableKeys(v, env);
      const shared =
        v.kind === 'credential' && env !== 'PROD' && keys.every((k) => read(k) === undefined);
      const sources = keys.map((k) => (shared ? k.replace('AI_' + env + '_', 'AI_NONPROD_') : k));
      if (v.kind === 'credential') {
        const filePair = read.inFile(sources[0]);
        ensure(sources.every((k) => read.inFile(k) === filePair));
        // A workspace may not redirect an inherited account to a different service.
        const endpoint = expandKey(urlKey, env);
        if (!filePair && read.inFile(endpoint))
          ensure(sameEndpoint(read(endpoint), process.env[endpoint]));
      }
      for (const [i, k] of keys.entries()) {
        const val = read(sources[i]);
        ensure(!v.required || !!val?.trim());
        if (val !== undefined) {
          ensure(Buffer.byteLength(val) <= 4096 && !val.includes('\0'));
          values[k] = val;
        }
      }
    }
    const p = profile();
    p.values = Object.fromEntries(
      Object.entries(values).filter(([k]) => !k.endsWith('_USERNAME') && !k.endsWith('_PASSWORD')),
    );
    p.refs.ES_AUTH = hash('compat');
    validate(dir, env, p, true);
    return values;
  }
  async resolve(w: RegisteredWorkspace, name: string, signal: AbortSignal) {
    const { state, revision } = await this.store.read(w, name, signal);
    const needLocal = state
      ? state.source === 'local'
      : !bundledNames.includes(name) || this.legacy.has(name);
    const local = needLocal ? await this.candidates(w, signal) : new Map<string, SkillSummary>();
    const source = state?.source ?? this.preferred(name, local);
    if (!state && !local.has(name) && !bundledNames.includes(name)) return;
    const dir = await this.directory(name, source, local, signal);
    const setup = async (env: string, active: AbortSignal): Promise<SkillSetup> => {
      const variables = dir.declaration?.variables ?? [];
      if (name === trace) ensure(dir.declaration);
      ensure(dir.declaration?.environments?.includes(env) ?? !env);
      const scope = this.scope(dir, env);
      const p = state?.profiles[scope] ?? profile();
      const values: Record<string, string> = {};
      const sensitive: string[] = [];
      let config,
        project = '',
        library;
      if (p.mode === 'compat') {
        Object.assign(values, await this.compat(w, dir, env, active));
        sensitive.push(...Object.keys(values).filter((k) => /_(USERNAME|PASSWORD)$/.test(k)));
      } else {
        validate(dir, env, p, true);
        if (name === trace && dir.declaration)
          ensure(p.target === hash(new URL(p.values[expandKey(urlKey, env)]).href));
        if (name !== trace && Object.keys(p.refs).length) {
          const urls = variables
            .filter((v) => v.type === 'url')
            .map((v) => p.values[expandKey(v.key, env)] ?? String(v.default ?? ''))
            .map((value) => (value ? new URL(value).href : ''));
          if (urls.length) ensure(p.target === hash(JSON.stringify(urls)));
        }
        for (const v of variables) {
          const key = expandKey(v.key, env);
          if (v.kind === 'value') {
            if (key in p.values || v.default !== undefined)
              values[key] = p.values[key] ?? String(v.default);
          } else if (p.refs[key]) {
            const { parts } = await this.store.credential(
              w,
              this.credentialsScope(dir, env),
              key,
              p.target,
              active,
              p.refs[key],
            );
            const keys = variableKeys(v, env);
            ensure(parts.length === keys.length);
            keys.forEach((k, i) => {
              values[k] = parts[i];
              sensitive.push(k);
            });
          }
        }
      }
      if (name === standards) {
        const c = await this.connection(active);
        project = await projectId(w.path, active);
        ensure(c && project);
        library = { url: c.baseUrl, account: c.account, user: c.user };
        const script = await standardsConfig(w, p, c, active, this.trustedFile());
        if (script) {
          config = script.config;
          if (script.key) {
            values[apiKey] = script.key;
            sensitive.push(apiKey);
          }
        }
      }
      const current = await this.directory(
        name,
        source,
        source === 'local' ? await this.candidates(w, active) : local,
        active,
      );
      ensure(dir.digest === current.digest && dir.root === current.root);
      const activity = this.activity(w, scope);
      const record = (result: Preparation) => {
        if (this.recent.size >= 256) this.recent.delete(this.recent.keys().next().value ?? '');
        this.recent.set(activity, result);
      };
      return {
        directory: dir,
        values,
        sensitive,
        config,
        library,
        project,
        revision,
        workspace: w.path,
        record,
      };
    };
    return { dir, setup };
  }
}
