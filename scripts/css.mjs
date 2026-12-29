import { readFile } from 'node:fs/promises';
import { transform } from 'lightningcss';
import { build } from 'esbuild';

export const css = {
  name: 'dev-doc-css-modules',
  setup(builder) {
    builder.onResolve({ filter: /mermaidSandbox\.ts\?sandbox$/ }, () => ({
      path: 'mermaidSandbox.ts?sandbox',
      namespace: 'sandbox',
    }));
    builder.onLoad({ filter: /mermaidSandbox\.ts\?sandbox$/ }, async () => {
      const result = await build({
        entryPoints: ['src/client/mermaidSandbox.ts'],
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: 'es2022',
      });
      return {
        loader: 'js',
        contents: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
      };
    });
    builder.onLoad({ filter: /\.module\.css$/ }, async ({ path }) => {
      const result = transform({
        filename: path,
        code: await readFile(path),
        cssModules: { pattern: 'devdoc_[local]_[hash]' },
      });
      const classes = Object.fromEntries(
        Object.entries(result.exports).map(([key, value]) => [key, value.name]),
      );
      return {
        loader: 'js',
        contents: `export default ${JSON.stringify(classes)}; export const cssText = ${JSON.stringify(result.code.toString())};`,
      };
    });
  },
};
