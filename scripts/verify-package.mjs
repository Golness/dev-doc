import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const archive = resolve(`dist/local-dev-doc-${pkg.version}.tgz`);
const listing = spawnSync('tar', ['-tf', archive], { encoding: 'utf8', windowsHide: true });
assert.equal(listing.status, 0, listing.stderr);
const { checkSkills } = await import('./skills.mjs');
const bundled = await checkSkills('.');
const assets = new Set([
  'package/data/skill-manifest.json',
  ...Object.entries(bundled).flatMap(([name, item]) =>
    item.files.map((f) => 'package/data/skills/' + name + '/' + f.path),
  ),
]);
const files = listing.stdout.trim().split(/\r?\n/);
assert.ok(files.includes('package/dev-doc.defaults.jsonc'));
assert.ok(files.includes('package/lib/host.js'));
assert.ok(files.includes('package/lib/delegation-mcp.js'));
assert.ok(files.includes('package/lib/client.js'));
assert.ok(files.includes('package/native/manifest.json'));
assert.ok(files.includes('package/LICENSE'));
assert.ok(files.includes('package/THIRD_PARTY_NOTICES.md'));
assert.ok(files.some((path) => /^package\/native\/[^/]+\/dev-doc-worker(?:\.exe)?$/.test(path)));
for (const path of assets) assert(files.includes(path), path);
for (const path of files) {
  if (assets.has(path)) continue;
  assert.match(
    path,
    /^package\/(?:LICENSE|THIRD_PARTY_NOTICES\.md|README\.md|package\.json|dev-doc\.defaults\.jsonc|cordis\.patch\.yml|dev-doc-logo\.svg|locale\/(?:en|zh)\.json|lib\/(?:host|client|delegation-mcp)\.js|native\/(?:manifest\.json|[^/]+\/dev-doc-worker(?:\.exe)?))$/,
  );
}
const isolated = await mkdtemp(join(tmpdir(), 'devdoc-package-'));
try {
  const extracted = spawnSync('tar', ['-xf', archive, '-C', isolated], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(extracted.status, 0, extracted.stderr);
  assert.deepEqual(await checkSkills(join(isolated, 'package')), bundled);
  const host = await import(pathToFileURL(join(isolated, 'package/lib/host.js')).href);
  assert.equal(typeof host.createScopedDelegationProvider, 'function');
  assert.equal(typeof host.createDelegationBackend, 'function');
  const clientText = await readFile(join(isolated, 'package/lib/client.js'), 'utf8');
  assert.doesNotMatch(
    clientText,
    /createFromBranch|type:\s*["']date["']/,
    'Package must not retain removed guidance or native date controls',
  );
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
  const require = createRequire(import.meta.url);
  const registrations = [];
  const disposers = [];
  let plugin;
  runInNewContext(await readFile(join(isolated, 'package/lib/client.js'), 'utf8'), {
    window: {
      __ModuleLoader__: {
        load(module) {
          assert.equal(module.id, '@local/dev-doc');
          plugin = module.factory((name) => {
            assert.ok(
              ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].includes(name),
              `Unexpected client runtime dependency: ${name}`,
            );
            return require(name);
          });
        },
      },
    },
    document: dom.window.document,
    navigator: dom.window.navigator,
  });
  assert.equal(typeof plugin?.apply, 'function');
  let openedSession;
  const close = plugin.apply({
    effect(setup) {
      const dispose = setup();
      disposers.push(dispose);
      return dispose;
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    uiWorkspace: {
      openSession(address) {
        openedSession = address;
      },
      async listDirectory(path) {
        return { path, truncated: false, entries: [{ name: 'docs', path: path + '/docs' }] };
      },
    },
    sidebarRightTabs: {
      register: (definition) => {
        assert.equal(definition.kind, 'dev-doc');
        return () => {};
      },
    },
    sidebarRight: {
      mounted: { getSnapshot: () => undefined, subscribe: () => () => {} },
      openTab() {},
    },
    slots: {
      inject: (_owner, setup) => setup(),
      register(options) {
        registrations.push(options);
        return () => {};
      },
    },
  });
  assert.deepEqual(
    registrations.map((item) => item.name),
    ['sidebar.footer.action', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'],
  );
  assert.ok(plugin.inject.includes('uiWorkspace'));
  for (const registration of registrations.slice(0, 2)) {
    const { api, openSubagent } = registration.inject();
    const address = {
      parentSessionId: 'dev-doc-' + 'a'.repeat(64),
      childSessionId: crypto.randomUUID(),
      mode: 'continuable',
    };
    openSubagent(address);
    assert.equal(openedSession, address);
    const result = await api.listDirectories('/workspace', new AbortController().signal);
    assert.equal(result.children[0].path, '/workspace/docs');
  }
  assert.equal(dom.window.document.querySelectorAll('style[data-dev-doc]').length, 1);
  const styles = dom.window.document.querySelector('style[data-dev-doc]')?.textContent ?? '';
  assert.ok(styles.includes('--select-left'), 'Packaged Client must install selector styles');
  assert.ok(styles.includes('--dsw-menu-surface-fill'), 'Selector must use host menu material');
  assert.ok(styles.includes('::backdrop'), 'Packaged Client must install modal styles');
  assert.ok(
    styles.includes('container-type'),
    'Packaged Client must install responsive file viewer styles',
  );
  close();
  for (const dispose of disposers.reverse()) {
    dispose();
  }
  assert.equal(dom.window.document.querySelectorAll('style[data-dev-doc]').length, 0);
  dom.window.close();
  const result = spawnSync(process.execPath, ['scripts/test.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, DEVDOC_PACKAGE_ROOT: join(isolated, 'package') },
    windowsHide: true,
  });
  assert.equal(result.status, 0, 'Isolated package verification failed');
  console.log(
    `Verified ${files.length} packaged files, Client factory and isolated Host/Worker execution.`,
  );
} finally {
  // Only the freshly created task-owned temporary directory is removed.
  await rm(isolated, { recursive: true, force: true });
}
