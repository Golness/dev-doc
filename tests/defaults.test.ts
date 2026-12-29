import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bounds,
  parseDefaultsText,
  clientDefaults,
  defaults,
  parseClientDefaults,
  parseDefaults,
} from '../src/shared/defaults';
import { ProfileDefaults } from '../src/host/defaults';
import { AgentRunner } from '../src/host/execution/runner';
import source from '../dev-doc.defaults.jsonc';
import workerSamples from './fixtures/worker-defaults.json';

test('every packaged setting documents its value, range, unit and reload behavior', () => {
  assert.deepEqual(parseDefaultsText(source), defaults);
  const rows = source.split(/\r?\n/);
  let section = '';
  const notes = new Map<string, string>();
  for (const [index, line] of rows.entries()) {
    const heading = /^  "([\w]+)": \{/.exec(line);
    if (heading) section = heading[1];
    const field = /^    "(\w+)":/.exec(line);
    if (!field) continue;
    const key = section + '.' + field[1];
    assert.ok(!notes.has(key), key);
    notes.set(key, rows[index - 1].trim());
  }
  const values: Record<string, Record<string, unknown>> = defaults;
  for (const [group, fields] of Object.entries(bounds)) {
    for (const [field, rule] of Object.entries(fields)) {
      const key = group + '.' + field;
      const note = notes.get(key);
      assert.ok(note, key);
      assert.match(note, /^\/\/ .*\p{Script=Han}.*。默认值 /u, key);
      const range =
        rule === 'boolean' ? 'true / false' : rule.join(typeof rule[0] === 'number' ? '～' : ' / ');
      const value = JSON.stringify(values[group][field]);
      assert.ok(note.includes(`默认值 ${value}，范围 ${range}，单位 `), key);
      assert.match(note, /单位 [^，]+，热加载 (是|否)（.+）。$/, key);
      if (field.endsWith('Ms')) assert.ok(note.includes('单位 毫秒'), key);
      if (field.endsWith('Px')) assert.ok(note.includes('单位 像素'), key);
      notes.delete(key);
    }
  }
  assert.equal(notes.size, 0);
  assert.deepEqual(parseDefaultsText('// line\r\n{"example":"https://local/"}'), {
    example: 'https://local/',
  });
});

test('closed defaults validate all fields and keep Settings and private values out of the catalog', () => {
  assert.deepEqual(parseDefaults(defaults), defaults);
  assert.deepEqual(parseClientDefaults(clientDefaults(defaults)), clientDefaults(defaults));
  assert.throws(() => parseClientDefaults(defaults), /INVALID_DEFAULTS/);
  for (const bad of [
    null,
    [],
    0,
    { requestTimeoutMs: 1000 },
    { defaultUsername: 'alex' },
    { ui: null },
    { ui: { noticeMs: 1.5 } },
    { ui: { hoverLeaveMs: -1 } },
    { ui: { typo: 1 } },
    { documents: { sort: 'unknown' } },
    { documents: { filtersOpen: 1 } },
    { documents: { branchKind: 'main' } },
    { ui: { selectSearchThreshold: 1 } },
    { ui: { selectMinWidthPx: 601 } },
    { ui: { selectMaxHeightPx: 159 } },
    { editor: { treeMaximumPx: 190 } },
    { polling: { jobBackoffMs: 1000, jobMs: 2000 } },
    { modelBridge: { concurrency: 5 } },
    { agents: { concurrency: 0 } },
    { openVikingHost: { apiKey: 'no' } },
    { yunxiao: { token: 'no' } },
    JSON.parse('{"__proto__":{}}'),
    JSON.parse('{"ui":{"constructor":1}}'),
  ])
    assert.throws(() => parseDefaults(bad), /INVALID_DEFAULTS/);
  assert.equal(parseDefaults({ ui: { hoverLeaveMs: 0 } }).ui.hoverLeaveMs, 0);
  for (const sample of workerSamples) {
    const parse = () => parseDefaults({ openVikingWorker: sample.override });
    if (sample.valid)
      assert.deepEqual(parse().openVikingWorker, {
        ...defaults.openVikingWorker,
        ...sample.override,
      });
    else assert.throws(parse, /INVALID_DEFAULTS/);
  }
});

test('profile reload shares reads, keeps last good values and restores omitted fields', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'devdoc-defaults-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const loader = new ProfileDefaults(root);
  assert.equal(await loader.load(), defaults);
  const directory = join(root, 'dev-doc');
  await mkdir(directory);
  const path = join(directory, 'dev-doc.defaults.jsonc');
  await writeFile(path, '// 并发上限\n{"agents":{"concurrency":2},"ui":{"hoverLeaveMs":0}}');
  const pending = loader.load();
  assert.equal(pending, loader.load());
  const first = await pending;
  const runner = new AgentRunner(loader);
  assert.equal(runner.available, 2);
  for (const invalid of [
    '{',
    '{"agents":{"concurrency":1},"ui":{"typo":2}}',
    ' '.repeat(65537),
    Buffer.of(255),
  ]) {
    await writeFile(path, invalid);
    await assert.rejects(new ProfileDefaults(root).load(), /DEFAULTS/);
    assert.equal(await loader.load(), first);
  }
  await writeFile(path, '{"agents":{"concurrency":1}}');
  const second = await loader.load();
  assert.equal(second.ui.hoverLeaveMs, defaults.ui.hoverLeaveMs);
  assert.equal(runner.available, 1);
  await rm(path);
  assert.equal(await loader.load(), defaults);
  assert.equal(runner.available, defaults.agents.concurrency);
  await runner.close();
});

test('profile defaults reject linked parent directories', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'devdoc-linked-defaults-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'other');
  await mkdir(target);
  await writeFile(join(target, 'dev-doc.defaults.jsonc'), '{}');
  await symlink(target, join(root, 'dev-doc'), 'junction');
  await assert.rejects(new ProfileDefaults(root).load(), /INVALID_DEFAULTS_FILE/);
});
