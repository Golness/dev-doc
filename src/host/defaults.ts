/** One bounded, on-demand read per Host instance. No file watcher survives disposal. */
import { settingsErrors } from '../shared/errors/settings';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { defaults, parseDefaults, parseDefaultsText, type Defaults } from '../shared/defaults';
import { AppError } from '../shared/errors';

const limit = 64 * 1024;
async function readOverrides(profile: string): Promise<Defaults> {
  const directory = join(profile, 'dev-doc');
  const filename = 'dev-doc.defaults.jsonc';
  const path = join(directory, filename);
  try {
    if (!(await lstat(directory)).isDirectory())
      throw new AppError(settingsErrors.invalidDefaultsFile);
    const metadata = await lstat(path);
    if (
      !metadata.isFile() ||
      relative(await realpath(profile), await realpath(path)) !== join('dev-doc', filename)
    )
      throw new AppError(settingsErrors.invalidDefaultsFile);
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.size > limit ||
        stat.dev !== metadata.dev ||
        stat.ino !== metadata.ino
      )
        throw new AppError(settingsErrors.invalidDefaultsFile);
      const buffer = Buffer.alloc(stat.size + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total !== stat.size || (await file.stat()).mtimeMs !== stat.mtimeMs)
        throw new AppError(settingsErrors.invalidDefaultsFile);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total));
      return parseDefaults(parseDefaultsText(raw));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return defaults;
    if (error instanceof AppError) throw error;
    throw new AppError(settingsErrors.defaultsUnreadable, 400, { cause: error });
  }
}

export class ProfileDefaults {
  private current?: Defaults;
  private reading?: Promise<Defaults>;
  private warned = false;

  constructor(private readonly profile: string) {}

  get snapshot() {
    return this.current ?? defaults;
  }

  get agents() {
    return this.snapshot.agents;
  }

  /** Initial failures reject activation. During edits keep a complete last-good snapshot. */
  load(): Promise<Defaults> {
    return (this.reading ??= readOverrides(this.profile)
      .then((snapshot) => {
        this.warned = false;
        this.current = snapshot;
        return snapshot;
      })
      .catch((error: unknown) => {
        if (!this.current) throw error;
        if (!this.warned)
          console.warn(
            'DevDoc dev-doc.defaults.jsonc:',
            error instanceof AppError ? error.code : settingsErrors.defaultsUnreadable,
          );
        this.warned = true;
        return this.current;
      })
      .finally(() => {
        this.reading = undefined;
      }));
  }
}
