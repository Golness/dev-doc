import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, posix } from 'node:path';
import assert from 'node:assert/strict';

export async function checkSkills(root, refresh = false) {
  const file = resolve(root, 'data/skill-manifest.json');
  const base = resolve(root, 'data/skills');
  const names = ['asd-ste100', 'development-standards', 'trace-diagnose'];
  assert.deepEqual((await readdir(base)).sort(), names);
  const manifest = {};
  for (const name of names) {
    const files = [];
    async function scan(path) {
      const full = resolve(base, name, path);
      const st = await lstat(full);
      assert(
        !st.isSymbolicLink() &&
          !/(^|\/)(\.|__pycache__|config\.local|node_modules)|\.pyc$/i.test(path),
      );
      if (st.isDirectory()) {
        for (const entry of (await readdir(full)).sort()) await scan(posix.join(path, entry));
        return;
      }
      assert(st.isFile() && st.size > 0 && st.size < 512 * 1024);
      const bytes = await readFile(full);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      assert(!text.includes('\r') && !text.includes('\0'));
      if (path.endsWith('.md')) {
        for (const [, ref] of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
          if (/^https?:/.test(ref)) continue;
          const target = posix.join(posix.dirname(path), ref);
          assert(!target.startsWith('../') && !posix.isAbsolute(target));
          await lstat(resolve(base, name, target));
        }
      }
      files.push({
        path,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
    await scan('');
    assert(files.some((f) => f.path === 'LICENSE'));
    const entry = await readFile(resolve(base, name, 'SKILL.md'), 'utf8');
    const header = /^---\n([\s\S]+?)\n---\n([\s\S]+)/.exec(entry);
    assert(header && header[2].trim() && header[1].split('\n').includes('name: ' + name));
    const description = /^description: *(?:>-?\n)?([\s\S]+?)(?:\n\w+:|$)/m
      .exec(header[1].replace(/\n +/g, ' '))?.[1]
      .replace(/^>-? |^"|"$/g, '')
      .trim();
    assert(description);
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    manifest[name] = {
      description,
      files,
      digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    };
  }
  if (refresh) await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), manifest);
  return manifest;
}
if (process.argv.includes('--refresh-skills')) await checkSkills('.', true);
