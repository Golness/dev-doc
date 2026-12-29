import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { css } from './css.mjs';

// Package verification must exercise the extracted files without rebuilding the local bundle.
const packageRoot = process.env.DEVDOC_PACKAGE_ROOT;
await access(join(packageRoot ?? process.cwd(), 'native/manifest.json'));
if (packageRoot === undefined) await import('./build.mjs');
await mkdir('.cache/tests', { recursive: true });
const names = [
  'defaults',
  'skills',
  'errors',
  'subagents',
  'delegation',
  'delegation-backends',
  'execution',
  'solution',
  'workspace',
  'host',
  'openviking',
  'openviking-general',
  'ui',
  'client-boundaries',
  'open-directory',
];
await build({
  entryPoints: names.map((name) => `tests/${name}.test.ts${name === 'ui' ? 'x' : ''}`),
  outdir: '.cache/tests',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  target: 'node22',
  plugins: [css],
  loader: { '.svg': 'text', '.jsonc': 'text' },
});
const result = spawnSync(
  process.execPath,
  [
    '--import',
    './tests/setup.mjs',
    '--test',
    // Worker suites use real Git processes with production timeouts.
    '--test-concurrency=2',
    ...names.map((name) => `.cache/tests/${name}.test.mjs`),
  ],
  { stdio: 'inherit' },
);
process.exitCode = result.status ?? 1;
