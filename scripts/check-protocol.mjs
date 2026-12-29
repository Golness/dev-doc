import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'versions-only': { type: 'boolean' } } });

const source = async (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const rust = Number(
  (await source('crates/protocol/src/lib.rs')).match(/VERSION: u32 = (\d+)/)?.[1],
);
const ts = Number((await source('src/shared/protocol.ts')).match(/PROTOCOL_VERSION = (\d+)/)?.[1]);
assert.match(await source('scripts/native.mjs'), /protocolVersion: PROTOCOL_VERSION/);
assert.match(
  await source('scripts/native.mjs'),
  /import \{ PROTOCOL_VERSION \} from '\.\.\/src\/shared\/protocol\.ts'/,
);
assert.ok(Number.isInteger(rust));
assert.equal(ts, rust, 'Rust and TS protocol versions differ');
const manifest = JSON.parse(await source('native/manifest.json'));
assert.equal(manifest.protocolVersion, rust, 'Rebuild the native Worker for this protocol');
const pkg = JSON.parse(await source('package.json'));
assert.equal(manifest.bundleVersion, pkg.version);
assert.match(await source('src/host/worker.ts'), /version: PROTOCOL_VERSION/);

console.log(`Protocol v${rust}: versions and native manifest passed.`);

// Standalone checks need both validators. CI already runs them in the workspace and package suites.
if (!values['versions-only']) {
  for (const [command, args] of [
    ['cargo', ['test', '--locked', '-p', 'dev-doc-protocol']],
    [process.execPath, ['scripts/test.mjs']],
  ]) {
    const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  }
  console.log(`Protocol v${rust}: shared contract tests passed.`);
}
