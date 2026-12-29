import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Subprocess } from '../src/host/contracts';

/** Emulate only the verified process service contract, running the real packaged Worker. */
export function processService() {
  const children: ReturnType<typeof spawn>[] = [];
  const service: Subprocess = {
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        stdio: 'pipe',
        windowsHide: true,
      });
      children.push(child);
      const done = once(child, 'close');
      child.stderr?.resume();
      return {
        stdin: child.stdin ?? undefined,
        stdout: child.stdout ?? undefined,
        done,
        terminate: () => {
          child.kill();
        },
        async waitForExit(signal) {
          if (child.exitCode !== null || child.signalCode !== null) {
            await done;
            return true;
          }
          if (signal?.aborted) {
            return false;
          }
          return new Promise<boolean>((resolve, reject) => {
            const abort = () => {
              cleanup();
              resolve(false);
            };
            const cleanup = () => signal?.removeEventListener('abort', abort);
            signal?.addEventListener('abort', abort, { once: true });
            void done.then(
              () => {
                cleanup();
                resolve(true);
              },
              (error) => {
                cleanup();
                reject(error);
              },
            );
          });
        },
      };
    },
  };
  return { service, children };
}
