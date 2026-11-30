import { scanRetained } from './scan-retained.mjs';

const text = value => typeof value === 'string' && value.length < 4096;

/**
 * How one summary stands against a revision, as `outcome`:
 *   exact    it lists exactly the files of one folder, each with the same bytes and mode (`matched` is true only here)
 *   partial  every file it lists is in the revision with the same bytes and mode, but it lists only some of the folder's files
 *   differs  a listed file is missing from the revision or its bytes or mode differ, or it lists nothing
 * Scan's summary of a whole repository normally lists only the files outside the item folders, so it is partial.
 *
 * Binds saved Scan summaries to a repository revision by content: every file a summary lists must
 * exist in the revision with the same SHA-256 and mode, at one consistent folder. `repo` holds the
 * revision's files as read through the signed-in account; the summaries are read by Scan's reader.
 */
export function matchSummaries(summaries, repo) {
  const byPath = new Map(repo.map(file => [file.path, file]));
  const bySha = new Map();
  for (const file of repo) {
    if (!bySha.has(file.sha256)) bySha.set(file.sha256, []);
    bySha.get(file.sha256).push(file);
  }
  return summaries.map(summary => {
    const files = summary.files ?? [];
    const row = { scanKey: summary.scanKey, label: summary.label, coverage: summary.coverage, files: files.length, repoFiles: repo.length };
    if (!files.length) return { ...row, matched: false, outcome: 'differs', reason: 'The summary lists no files to compare.' };
    const first = files[0];
    const prefixes = (bySha.get(first.sha256) ?? []).filter(file => file.mode === first.mode && (file.path === first.path || file.path.endsWith('/' + first.path)))
      .map(file => file.path.slice(0, file.path.length - first.path.length));
    let best = { count: 0 }, partial;
    for (const prefix of prefixes) {
      const count = files.filter(file => { const found = byPath.get(prefix + file.path); return found && found.sha256 === file.sha256 && found.mode === file.mode; }).length;
      if (count > best.count) best = { prefix, count };
      if (count === files.length) {
        const inFolder = repo.filter(file => prefix === '' || file.path.startsWith(prefix)).length;
        // Matched means the summary covers exactly the files of one folder. Listing only some of them says nothing about the rest.
        if (inFolder === files.length) return { ...row, matched: true, outcome: 'exact', folder: prefix.replace(/\/$/, '') || '.', exactFolder: true };
        partial ??= { folder: prefix.replace(/\/$/, '') || '.', inFolder };
      }
    }
    if (partial) return { ...row, matched: false, outcome: 'partial', folder: partial.folder, exactFolder: false, inFolder: partial.inFolder,
      reason: 'Every file it lists is in "' + partial.folder + '" with the same bytes and mode. It lists ' + files.length + ' of the ' + partial.inFolder +
        ' files there; the rest of the folder has no result in this summary.' };
    const missing = files.find(file => !prefixes.some(prefix => { const found = byPath.get(prefix + file.path); return found?.sha256 === file.sha256 && found.mode === file.mode; })) ?? first;
    return { ...row, matched: false, outcome: 'differs', reason: best.count
      ? best.count + ' of ' + files.length + ' files match. "' + missing.path + '" is missing or differs at this revision.'
      : '"' + first.path + '" is not in this revision with the same bytes and mode.' };
  });
}

export async function selfScanMatch({ outDir, files, repo }) {
  const { readSummary } = await import('@aihq/scan/read');
  if (!Array.isArray(repo) || repo.length > 5000 || repo.some(file => !text(file?.path) || !/^[a-f0-9]{64}$/.test(file?.sha256 ?? '') || !['100644', '100755'].includes(file?.mode))) {
    return { status: 'invalid', reason: 'The revision files were not supplied.' };
  }
  const summaries = [];
  const problems = [];
  if (typeof outDir === 'string') {
    const kept = await scanRetained({ outDir, brief: true });
    for (const key of kept.keys) {
      const { readFile } = await import('node:fs/promises');
      const parsed = readSummary(await readFile(outDir + '/' + key.folder + '/summary.json'));
      if (parsed.status === 'ok') summaries.push(parsed.summary);
    }
    problems.push(...kept.problems);
  }
  for (const entry of Array.isArray(files) ? files.slice(0, 200) : []) {
    const parsed = typeof entry === 'string' ? readSummary(Buffer.from(entry)) : { status: 'invalid' };
    if (parsed.status === 'ok') summaries.push(parsed.summary); else problems.push({ reason: 'A supplied file is not a Scan summary.' });
  }
  return { status: 'read', matches: matchSummaries(summaries, repo), problems };
}
