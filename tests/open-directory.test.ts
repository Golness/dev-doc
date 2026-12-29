import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDirectory } from '../src/host/open-directory';

// Verify the visible launcher contract without creating user windows during the test suite.
test('directory handoff preserves a Unicode path as one argument and never hides Explorer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'devdoc-open-'));
  const directory = join(root, '空格 目录');
  await mkdir(directory);
  let calls = 0;
  let fail = false;
  const mock = t.mock.method(
    childProcess,
    'spawn',
    (program: string, args: string[], options: SpawnOptions) => {
      calls++;
      assert.equal(
        program,
        process.platform === 'win32'
          ? 'explorer.exe'
          : process.platform === 'darwin'
            ? 'open'
            : 'xdg-open',
      );
      assert.equal(args.length, 1);
      assert.equal(options.windowsHide, false);
      assert.equal(options.shell, undefined);
      const child = Object.assign(new EventEmitter(), { unref() {} });
      process.nextTick(() => child.emit(fail ? 'error' : 'spawn'));
      return child;
    },
  );
  syncBuiltinESMExports();
  try {
    await openDirectory(directory, root, new AbortController().signal);
    assert.equal(mock.mock.calls[0].arguments[1][0], await realpath(directory));
    fail = true;
    await assert.rejects(openDirectory(directory, root, new AbortController().signal), {
      message: 'OPEN_DIRECTORY_FAILED',
    });
    assert.equal(calls, 2);
    await assert.rejects(openDirectory(root, directory, new AbortController().signal), {
      message: 'PATH_OUTSIDE_WORKSPACE',
    });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(openDirectory(directory, root, controller.signal));
    assert.equal(calls, 2);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});
