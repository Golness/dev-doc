import { PROTOCOL_VERSION } from '../src/shared/protocol.ts';
import { spawnSync } from 'node:child_process';
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const build = spawnSync('cargo', ['build', '--release', '--locked', '-p', 'dev-doc-worker'], {
  stdio: 'inherit',
});
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}
const extension = process.platform === 'win32' ? '.exe' : '';
const directory = `native/${process.platform}-${process.arch}`;
await mkdir(directory, { recursive: true });
await mkdir('dist', { recursive: true });
const binary = `${directory}/dev-doc-worker${extension}`;
await copyFile(`target/release/dev-doc-worker${extension}`, binary);
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
await writeFile(
  'native/manifest.json',
  JSON.stringify(
    {
      protocolVersion: PROTOCOL_VERSION,
      bundleVersion: pkg.version,
      platform: process.platform,
      arch: process.arch,
      sha256: createHash('sha256')
        .update(await readFile(binary))
        .digest('hex'),
    },
    null,
    2,
  ) + '\n',
);
