import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker } from '../../src/host/worker';
import { processService } from '../helpers';

export async function workerTest(
  run: (worker: Awaited<ReturnType<typeof startWorker>>, profile: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'dev-doc-agents-'));
  try {
    const worker = await startWorker(
      processService().service,
      process.env.DEVDOC_PACKAGE_ROOT ?? process.cwd(),
      join(dir, 'state.sqlite3'),
    );
    try {
      await run(worker, dir);
    } finally {
      await worker.close();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
