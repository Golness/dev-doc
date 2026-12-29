import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import {
  assertBundlePlatform,
  evaluatePluginCompatibility,
  getDshRuntimeVersion,
} from '@deepseek-ai/dsh-app-boot';

const { values } = parseArgs({
  options: { package: { type: 'boolean' }, host: { type: 'string' } },
});
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const source = read('package.json');
const target = getDshRuntimeVersion();
const lock = read('package-lock.json').packages[''];
assert.equal(target, '0.4.0-rc.1');
assert.deepEqual(lock.engines, source.engines);
assert.deepEqual(lock.devDependencies, source.devDependencies);
assert.ok(
  semver.satisfies(process.version, source.engines.node),
  'Unsupported Node ' + process.version,
);
for (const [name, version] of Object.entries(source.devDependencies)) {
  if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, target, name);
}

function check(manifest) {
  assert.equal(manifest.engines.dsh, target);
  assert.deepEqual(manifest.dsh.bundle.platforms, ['win32']);
  assert.equal(manifest.dsh.client.platform, 'web');
  for (const version of [target, target + '+local']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined);
  }
  for (const version of ['0.3.0-rc.2', '0.4.0-alpha.3', '0.4.0-rc.2', '0.4.0', '0.5.0-alpha.1']) {
    const mismatch = evaluatePluginCompatibility(manifest, {}, version);
    assert.equal(mismatch?.requirements['engines.dsh'], target, version);
    assert.equal(mismatch.exempted, false);
  }
  const platforms = manifest.dsh.bundle.platforms;
  assertBundlePlatform(platforms, 'win32');
  for (const platform of ['darwin', 'linux'])
    assert.throws(() => assertBundlePlatform(platforms, platform));
}

check(source);
if (values.package || values.host) {
  const archive = resolve('dist', `local-dev-doc-${source.version}.tgz`);
  const packed = (name) =>
    JSON.parse(
      execFileSync('tar', ['-xOf', archive, 'package/' + name], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    );
  const pkg = packed('package.json');
  check(pkg);
  for (const key of ['name', 'version', 'engines', 'dsh', 'exports']) {
    assert.deepEqual(pkg[key], source[key], key);
  }
  const native = packed('native/manifest.json');
  assert.deepEqual(native, read('native/manifest.json'));
  assert.equal(native.bundleVersion, pkg.version);
  assert.equal(native.platform, 'win32');
  assert.equal(native.arch, 'x64');
  assert.equal(process.arch, native.arch);
  assertBundlePlatform(pkg.dsh.bundle.platforms, process.platform);

  if (values.host !== undefined) {
    // A checkout can report the new manifest version while its lib files are still old.
    const root = resolve(values.host);
    const cli = join(root, 'apps/cli/lib/bin.js');
    const version = execFileSync(process.execPath, [cli, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    }).trim();
    assert.equal(version, target, 'Unexpected DSH CLI version');
    const load = (dir) => import(pathToFileURL(join(root, 'packages', dir, 'lib/index.js')).href);
    const boot = await load('boot/app-boot');
    assert.equal(boot.getDshRuntimeVersion(), version);
    assert.equal(boot.evaluatePluginCompatibility(pkg, {}, version), undefined);
    boot.assertBundlePlatform(pkg.dsh.bundle.platforms, process.platform);
    const { ModelController } = await load('api/settings-controller');
    assert.equal(typeof ModelController.prototype.catalog, 'function');
    const { apply } = await load('subagent/subagent-spawn-in-process');
    let spawn;
    apply(
      {
        subagents: {
          registerProvider(provider) {
            spawn = provider;
          },
        },
      },
      { providerName: 'spawn' },
    );
    assert.equal(spawn?.continuable, true);
    const { WorkspaceRegistry } = await load('workspace/workspace');
    const { Context } = await import('@deepseek-ai/cordis');
    assert.equal(
      typeof new WorkspaceRegistry(new Context()).environments.mainDirectory,
      'function',
    );
    console.log('Preflight passed for', cli);
  }
}
console.log(
  'Compatibility passed for DSH',
  target,
  values.package || values.host ? 'and Windows x64 archive' : 'source',
);
