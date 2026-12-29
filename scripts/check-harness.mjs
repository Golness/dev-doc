import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import semver from 'semver';
import pkg from '../package.json' with { type: 'json' };

const root = resolve(process.argv[2] ?? '../deepseek-harness');
const commit = 'a27af8b2726eccfcbdbffc1c79b5100248bb81bc';
const git = (...args) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).trim();
const read = (file) => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n').trimEnd();
const files = [
  'package.json',
  ...[
    'boot/app-boot/src/plugin-compatibility.ts',
    'workspace/workspace/src/types.ts',
    'workspace/workspace/src/environments.ts',
    'workspace/workspace/src/index.ts',
    'api/settings-controller/src/models.ts',
    'api/settings-controller/src/index.ts',
    'subagent/subagent/src/types.ts',
    'subagent/subagent-spawn-in-process/src/index.ts',
    'core/tools/src/contracts.ts',
    'core/tools/src/index.ts',
    'subprocess/subprocess/src/types.ts',
    'host/webserver/src/index.ts',
    'client/web/src/platform.ts',
    'client/ui-react/package.json',
    'client/ui-sidebar/src/client/contract/slots.ts',
    'client/ui-sidebar-right/src/client/contract/slots.ts',
    'client/ui-sidebar-right/src/client/service.ts',
    'client/ui-workspace/src/client/navigation.ts',
    ...pkg.dsh.client.inject.map(
      (name) => 'client/' + name.replace('@deepseek-ai/dsh-client-', '') + '/package.json',
    ),
  ].map((path) => 'packages/' + path),
];
const head = git('rev-parse', 'HEAD');
const changed = git('diff', '--name-only', commit, '--', ...files);
assert.equal(changed, '', 'Review DSH contract changes before upgrading:\n' + changed);
assert.equal(head, commit, 'Review the DSH baseline before updating the pinned commit');
git('ls-files', '--error-unmatch', '--', ...files);
const harness = JSON.parse(read('package.json'));
assert.equal(harness.version, pkg.engines.dsh);
assert.equal(harness.engines.node, pkg.engines.node);
const ui = JSON.parse(read('packages/client/ui-react/package.json'));
for (const name of ['react', 'react-dom']) {
  assert.ok(semver.satisfies(pkg.devDependencies[name], ui.devDependencies[name]), name);
}
const platform = read('packages/client/web/src/platform.ts');
for (const name of ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']) {
  assert.ok(platform.includes("'" + name + "'"), name);
}
const slots = ['ui-sidebar', 'ui-sidebar-right']
  .map((name) => read('packages/client/' + name + '/src/client/contract/slots.ts'))
  .join('\n');
const client = readFileSync('src/client/index.cts', 'utf8');
const injections = [...client.matchAll(/slots\.inject\('([^']+)'/g)];
assert.equal(injections.length, 3);
for (const [, name] of injections) assert.ok(slots.includes("'" + name + "'"), name);
for (const file of files.filter(
  (path) => path.endsWith('/package.json') && !path.includes('/ui-react/'),
)) {
  assert.ok(pkg.dsh.client.inject.includes(JSON.parse(read(file)).name), file);
}
assert.equal(
  read('packages/subprocess/subprocess/src/types.ts'),
  readFileSync('tests/fixtures/dsh/subprocess-types.ts', 'utf8').replaceAll('\r\n', '\n').trimEnd(),
);
console.log('DSH', head, files.length, 'contract files, slots and subprocess snapshot passed');
