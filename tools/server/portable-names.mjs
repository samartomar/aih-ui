import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;

/**
 * Why one segment of a repository path may not become a file or folder name on this machine, or null.
 * A Git name is any bytes except slash and NUL, so a name that a Windows checkout would refuse
 * (a backslash, a drive colon, a device name, a trailing dot) is ordinary data to GitHub's API.
 */
export function segmentProblem(segment) {
  if (typeof segment !== 'string' || segment === '') return 'empty name';
  if (segment === '.' || segment === '..') return 'a relative name';
  if (/[\\/:*?"<>|]/.test(segment)) return 'a separator, drive or reserved character';
  if (/[\u0000-\u001f\u007f]/.test(segment)) return 'a control character';
  if (/[. ]$/.test(segment)) return 'ends in a dot or space';
  if (DEVICE.test(segment)) return 'a Windows device name';
  if (segment.toLowerCase() === '.git') return 'a Git control folder';
  return null;
}

/**
 * Checks every name of one revision before anything is written. Returns the problems found, each with
 * the path and the reason; an empty list means the whole set may be materialized. Names that differ
 * only by case collide on Windows and macOS, so they count as duplicates, as does a file whose path is
 * also another entry's folder.
 */
export function nameProblems(paths) {
  const problems = [], seen = new Map();
  for (const path of paths) {
    const segments = typeof path === 'string' ? path.split('/') : [];
    const bad = segments.map(segmentProblem).find(Boolean) ?? (segments.length ? null : 'empty name');
    if (bad) { problems.push({ path: String(path), reason: 'unsafe name: ' + bad }); continue; }
    const folded = path.toLowerCase();
    if (seen.has(folded)) { problems.push({ path, reason: 'unsafe name: duplicates ' + seen.get(folded) + ' when case is ignored' }); continue; }
    seen.set(folded, path);
  }
  for (const [folded, path] of seen) {
    const parts = folded.split('/');
    for (let length = 1; length < parts.length; length++) {
      const parent = parts.slice(0, length).join('/');
      if (seen.has(parent)) { problems.push({ path, reason: 'unsafe name: ' + seen.get(parent) + ' is both a file and a folder when case is ignored' }); break; }
    }
  }
  return problems;
}

const inside = (root, target) => { const name = relative(root, target); return name !== '' && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name); };

/**
 * Writes one file of a revision under `root`. The target is resolved and must stay inside the folder,
 * no folder on the way may be a link or junction, and an existing file is never overwritten.
 */
export async function writeContained(root, repositoryPath, bytes) {
  const problem = nameProblems([repositoryPath])[0];
  if (problem) throw Object.assign(new Error('Refused to write "' + repositoryPath + '": ' + problem.reason), { code: 'UNSAFE_NAME' });
  await mkdir(root, { recursive: true });
  const base = await realpath(root);
  const target = resolve(base, ...repositoryPath.split('/'));
  if (!inside(base, target)) throw Object.assign(new Error('Refused to write "' + repositoryPath + '": outside its folder'), { code: 'UNSAFE_NAME' });
  let folder = base;
  for (const segment of relative(base, dirname(target)).split(sep).filter(Boolean)) {
    folder = join(folder, segment);
    const existing = await lstat(folder).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      throw Object.assign(new Error('Refused to write "' + repositoryPath + '": a link or file is in the way'), { code: 'UNSAFE_NAME' });
    }
    if (!existing) await mkdir(folder);
  }
  if (!inside(base, join(await realpath(dirname(target)), 'x'))) throw Object.assign(new Error('Refused to write "' + repositoryPath + '": outside its folder'), { code: 'UNSAFE_NAME' });
  await writeFile(target, bytes, { flag: 'wx' });
}
