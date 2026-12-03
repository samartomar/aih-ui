import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchFolder } from './team-entry.mjs';

const hash = value => createHash('sha256').update(value).digest();

/** A different operator code for every home review. Launch codes cannot confirm home changes. */
export function pluginHomeCodes(directory, home) {
  let held, busy = Promise.resolve(), failed = [];
  const file = async () => join(await launchFolder(directory, home), 'home-code.txt');
  const inOrder = task => {
    const result = busy.then(task);
    busy = result.catch(() => {});
    return result.catch(() => false);
  };
  return {
    file,
    issue: ({ id, digest }) => inOrder(async () => {
      held = undefined;
      const code = randomBytes(32).toString('base64url');
      const path = await file(), pending = path + '.' + randomUUID();
      try {
        await writeFile(pending, 'Review ' + digest + '\nCode   ' + code + '\n', { flag: 'wx', mode: 0o600 });
        await rename(pending, path);
      } catch (error) {
        await unlink(pending).catch(() => {});
        throw error;
      }
      held = { id, digest, hash: hash(code) };
      return true;
    }),
    use: (code, { id, digest }) => inOrder(async () => {
      const now = Date.now();
      failed = failed.filter(time => time > now - 15 * 60 * 1000);
      if (failed.length >= 10) return 'limit';
      if (!held || held.id !== id || held.digest !== digest) return false;
      if (typeof code !== 'string' || code.length > 200 || !timingSafeEqual(held.hash, hash(code.trim()))) {
        failed.push(now);
        return false;
      }
      held = undefined;
      await unlink(await file()).catch(() => {});
      return true;
    }),
  };
}
