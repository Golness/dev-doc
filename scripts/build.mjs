import { checkSkills } from './skills.mjs';
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { css } from './css.mjs';

await checkSkills('.');
await mkdir('lib', { recursive: true });
const client = await build({
  entryPoints: ['src/client/index.cts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [css],
  loader: { '.svg': 'text', '.jsonc': 'text' },
});
await writeFile(
  'lib/client.js',
  `window.__ModuleLoader__.load({id:"@local/dev-doc",factory:function(require){\nvar module={exports:{}};var exports=module.exports;\n${client.outputFiles[0].text}\nreturn module.exports;\n}});\n`,
);
await build({
  entryPoints: ['src/host/index.ts'],
  outfile: 'lib/host.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  loader: { '.jsonc': 'text' },
  target: 'node22',
});
await build({
  entryPoints: ['src/host/delegation/backends/relay.ts'],
  outfile: 'lib/delegation-mcp.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
});
