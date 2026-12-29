import { mkdir, mkdtemp, writeFile, realpath, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ensure, variableKeys, type Preparation } from '../../shared/skills';
import { contained, hash, inspectDirectory, type Directory } from './directory';

export interface SkillSetup {
  directory: Directory;
  workspace: string;
  project: string;
  revision: number;
  record?: (value: Preparation) => void;
  library?: { account: string; user: string; url: string };
  config?: { account: string; user: string; url: string; repo: string };
  values: Record<string, string>;
  sensitive: string[];
}
export interface TaskProjection {
  /** Only a trusted deployment launcher can translate already mounted resources. */
  path(local: string): string;
  service?(url: string): string;
}
export type Setup = (environment: string, signal: AbortSignal) => Promise<SkillSetup>;
export type Task = Awaited<ReturnType<typeof prepareTask>>;
export interface ShellScope {
  shellEnv: {
    register(contributor: {
      name: string;
      variables: Record<string, { description: string }>;
      resolve(exec: { agent?: object }): Record<string, string>;
    }): () => void;
  };
  effect(setup: () => () => void, label: string): unknown;
}
const agents = new WeakMap<object, () => Record<string, string>>();
let registered = 0;
export function registerShell(scope: ShellScope) {
  const release = scope.shellEnv.register({
    name: 'dev-doc-task',
    variables: {
      DSH_DEVDOC_TASK: {
        description:
          'Private task environment for the DevDoc shell prelude. Never print or persist.',
      },
    },
    resolve(exec) {
      return exec.agent ? (agents.get(exec.agent)?.() ?? {}) : {};
    },
  });
  registered++;
  scope.effect(
    () => () => {
      registered--;
      release();
    },
    'dev-doc: task shell',
  );
}
export async function prepareTask(setup: SkillSetup, signal: AbortSignal) {
  const { directory, project, workspace, config } = setup;
  const root = await mkdtemp(join(tmpdir(), 'devdoc-skill-'));
  const values = { ...setup.values };
  const clear = new Set<string>();
  for (const v of directory.declaration?.variables ?? []) {
    for (const env of [...(directory.declaration?.environments ?? ['']), 'NONPROD'])
      for (const k of variableKeys(v, env)) clear.add(k);
  }
  const overlays = new Set([values]);
  const bindings = new Set<object>();
  let closed = false;
  const teardown = async () => {
    closed = true;
    for (const agent of bindings) agents.delete(agent);
    bindings.clear();
    for (const overlay of overlays) for (const key of Object.keys(overlay)) delete overlay[key];
    overlays.clear();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    signal.throwIfAborted();
    if (directory.name === 'trace-diagnose' && directory.declaration) {
      const source = await realpath(resolve(workspace, values.AI_PROJECTS_DIR || '.'));
      ensure(contained(await realpath(workspace), source) && (await stat(source)).isDirectory());
      values.AI_PROJECTS_DIR = source;
      values.AI_TRACE_DIAGNOSE_OUTPUT_DIR = join(root, 'reports');
      await mkdir(values.AI_TRACE_DIAGNOSE_OUTPUT_DIR);
    }
    if (config) {
      const path = join(root, 'standards.json');
      await writeFile(path, JSON.stringify(config), { flag: 'wx', mode: 0o600, signal });
      values.AI_DEVELOPMENT_STANDARDS_CONFIG = path;
    }
    if (setup.library)
      await writeFile(
        join(root, 'standards-read.json'),
        JSON.stringify({ ...setup.library, project }),
        { flag: 'wx', mode: 0o600, signal },
      );
    const needsShell = clear.size > 0;
    const ps = join(root, 'activate.ps1'),
      sh = join(root, 'activate.sh');
    if (needsShell) {
      // DSH only accepts managed DSH_* keys. This file contains no values.
      const remove = [...clear]
        .map((k) => "Remove-Item -ErrorAction SilentlyContinue -LiteralPath 'Env:" + k + "'")
        .join('\n');
      await writeFile(
        ps,
        remove +
          '\n' +
          [
            'try {',
            '$devDocTask = ConvertFrom-Json -AsHashtable -InputObject $env:DSH_DEVDOC_TASK -ErrorAction Stop',
            'if ($devDocTask -isnot [System.Collections.IDictionary]) { throw }',
            'Remove-Item -LiteralPath Env:DSH_DEVDOC_TASK',
            'foreach ($key in $devDocTask.Keys) { [Environment]::SetEnvironmentVariable($key,$devDocTask[$key],"Process") }',
            'Remove-Variable devDocTask',
            "$env:PYTHONDONTWRITEBYTECODE='1'",
            'Set-Location -LiteralPath $PSScriptRoot -ErrorAction Stop',
            "} catch { throw 'Task environment unavailable' }",
          ].join('\n'),
        { signal, flag: 'wx' },
      );
      await writeFile(
        sh,
        [
          'set +x',
          'export PYTHONDONTWRITEBYTECODE=1',
          'unset ' + [...clear].join(' '),
          ': "${DSH_DEVDOC_TASK:?Missing task environment}"',
          'devdoc_ready=',
          'while IFS= read -r -d "" pair; do',
          '  if [[ -z "$pair" ]]; then devdoc_ready=1; break; fi',
          '  export "$pair" || exit 1',
          'done < <("${DSH_NODE_EXECUTABLE:-node}" -e \'try{const data=JSON.parse(process.env.DSH_DEVDOC_TASK);if(!data||typeof data!=="object"||Array.isArray(data))process.exit(1);for(const [k,v] of Object.entries(data))process.stdout.write(k+"="+v+"\\0");process.stdout.write("\\0")}catch{process.exit(1)}\')',
          '[[ "$devdoc_ready" == 1 ]] || exit 1',
          'unset devdoc_ready pair',
          'unset DSH_DEVDOC_TASK',
          'cd -- "$(dirname -- "${BASH_SOURCE[0]}")" || exit 1',
        ].join('\n'),
        { signal, flag: 'wx' },
      );
    }
    const prefixes = {
      pwsh: ". '" + ps.replaceAll("'", "''") + "'; ",
      bash: ". '" + sh.replaceAll("'", "'\\''") + "'; ",
    };
    const projectHint = project
      ? 'Standards project ' +
        project +
        '. Read the saved library identity in ' +
        JSON.stringify(join(root, 'standards-read.json')) +
        '. Verify the current project index and applicable references. Report any access gaps. Use the generated script configuration only when present. '
      : '';
    let position: Preparation = {
      path: directory.root,
      method: 'native',
      revision: setup.revision,
      outcome: 'prepared',
    };
    const report = (outcome: Preparation['outcome']) => setup.record?.({ ...position, outcome });
    signal.throwIfAborted();
    return {
      name: directory.name,
      digest: directory.digest,
      root,
      needsShell,
      report,
      bind(agent: object) {
        signal.throwIfAborted();
        ensure(!closed && registered > 0 && !agents.has(agent));
        bindings.add(agent);
        agents.set(agent, () =>
          signal.aborted
            ? ({} as Record<string, string>)
            : { DSH_DEVDOC_TASK: JSON.stringify(values) },
        );
        return () => {
          if (bindings.delete(agent)) agents.delete(agent);
        };
      },
      accepts(name: string, args: unknown) {
        if (!needsShell || (name !== 'pwsh' && name !== 'bash')) return true;
        return (
          !!args &&
          typeof args === 'object' &&
          'command' in args &&
          typeof args.command === 'string' &&
          args.command.startsWith(prefixes[name])
        );
      },
      instructions:
        projectHint +
        (needsShell
          ? 'Start every foreground pwsh command with ' +
            JSON.stringify(prefixes.pwsh) +
            ' or bash with ' +
            JSON.stringify(prefixes.bash) +
            '. Use the task directory and inherited variables only. Never print credentials. '
          : ''),
      leaks(text: string) {
        return setup.sensitive.some(
          (k) =>
            !!values[k] &&
            (text.includes(values[k]) || text.includes(JSON.stringify(values[k]).slice(1, -1))),
        );
      },
      async launch(installed?: string, shared = true, projection?: TaskProjection) {
        signal.throwIfAborted();
        ensure(!closed);
        let location = directory.root,
          reuse = false;
        if (installed && isAbsolute(installed)) {
          try {
            reuse =
              (await inspectDirectory(installed, directory.name, signal, 'local')).digest ===
              directory.digest;
          } catch {
            signal.throwIfAborted();
          }
        }
        if (!reuse && !shared) {
          location = join(root, 'skills', directory.name);
          for (const file of directory.files) {
            const destination = join(location, file.path);
            const bytes = await readFile(join(directory.root, file.path), { signal });
            ensure(hash(bytes) === file.sha256);
            await mkdir(dirname(destination), { recursive: true });
            await writeFile(destination, bytes, { signal, flag: 'wx' });
          }
        }
        if (!reuse)
          ensure(
            (await inspectDirectory(location, directory.name, signal, 'local')).digest ===
              directory.digest,
          );
        const mapped = (local: string) => {
          if (!projection) return local;
          const result = projection.path(local);
          ensure(
            typeof result === 'string' &&
              /^(?:[a-z]:[\\/]|\/)/i.test(result) &&
              !/[\0\r\n]/.test(result),
          );
          return result;
        };
        const service = (url: string) => {
          if (!projection) return url;
          const result = projection.service?.(url) ?? url;
          const parsed = new URL(result);
          ensure(
            !parsed.username &&
              !parsed.password &&
              !parsed.search &&
              !parsed.hash &&
              (parsed.protocol === 'https:' ||
                (parsed.protocol === 'http:' && new URL(url).protocol === 'http:')) &&
              !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname),
          );
          return parsed.href;
        };
        const env: Record<string, string> = { ...values, PYTHONDONTWRITEBYTECODE: '1' };
        if (projection) {
          for (const k of Object.keys(env)) {
            if (k.endsWith('_ES_URL')) env[k] = service(env[k]);
            if (
              [
                'AI_PROJECTS_DIR',
                'AI_TRACE_DIAGNOSE_OUTPUT_DIR',
                'AI_DEVELOPMENT_STANDARDS_CONFIG',
              ].includes(k)
            )
              env[k] = mapped(env[k]);
          }
          if (config)
            await writeFile(
              values.AI_DEVELOPMENT_STANDARDS_CONFIG,
              JSON.stringify({ ...config, repo: mapped(config.repo), url: service(config.url) }),
              { signal },
            );
          if (setup.library)
            await writeFile(
              join(root, 'standards-read.json'),
              JSON.stringify({ ...setup.library, project, url: service(setup.library.url) }),
              { signal },
            );
        }
        location = mapped(reuse && installed ? installed : location);
        const entry =
          !projection && !shared
            ? './skills/' + directory.name + '/SKILL.md'
            : location.replace(/[\\/]$/, '') + '/SKILL.md';
        signal.throwIfAborted();
        ensure(!closed);
        overlays.add(env);
        position = {
          ...position,
          method: reuse ? 'name' : shared ? 'shared' : 'copy',
          path: location,
        };
        report('prepared');
        const prefix =
          (project
            ? projectHint.replace(JSON.stringify(join(root, 'standards-read.json')), () =>
                JSON.stringify(mapped(join(root, 'standards-read.json'))),
              )
            : '') +
          'Use ' +
          directory.name +
          (reuse ? ' by name.' : ' at ' + JSON.stringify(location) + '.') +
          (!reuse
            ? ' Read ' +
              JSON.stringify(entry) +
              ' from this exact directory. Resolve all relative scripts and references there. Do not search for another installation of the same name.'
            : ' Follow SKILL.md and its relative resources.') +
          ' Keep the task working directory and use only its environment. Never expose credentials.\n';
        return { cwd: root, executionCwd: mapped(root), prefix, env, clear: [...clear] };
      },
      teardown,
    };
  } catch (error) {
    await teardown();
    throw error;
  }
}
