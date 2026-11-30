import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { describeItems } from './repository-scan.mjs';

const keyFolder = /^git-sha(?:1-[a-f0-9]{40}|256-[a-f0-9]{64})$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (root, file) => { const name = relative(root, file); return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep); };

/**
 * Reads what a Scan output folder holds, key by key: each summary is read by Scan's public reader,
 * each SARIF file must carry the SHA-256 name and digest the summary pins. A key folder whose
 * files are incomplete or fail those checks is reported as a problem and is not presented.
 */
export async function scanRetained({ outDir, brief = false }) {
  if (typeof outDir !== 'string' || !isAbsolute(outDir)) throw new Error('Choose a retained Scan output folder.');
  const [{ readSummary, readFindings }] = await Promise.all([import('@aihq/scan/read')]);
  const root = await realpath(outDir);
  const folders = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && keyFolder.test(entry.name))
    .map(entry => entry.name).sort();
  const keys = [], problems = [], results = [], entries = [];
  async function readOutput(path) {
    const file = await realpath(path);
    if (!inside(root, file)) throw new Error('Scan returned an unexpected output file.');
    return readFile(file);
  }
  for (const folder of folders) {
    try {
      const summaryPath = join(root, folder, 'summary.json');
      const wire = await readOutput(summaryPath);
      const checked = readSummary(wire);
      if (checked.status !== 'ok') throw new Error('summary unreadable');
      const files = [];
      for (const record of checked.summary.sarif ?? []) {
        const bytes = await readOutput(join(root, folder, record.path));
        const digest = sha256(bytes);
        if (digest !== record.sha256 || record.path !== 'sarif/' + digest + '.sarif') throw new Error('SARIF file does not match its pinned name');
        files.push({ file: record.path, sha256: digest, bytes: bytes.length });
      }
      let bundle;
      try { const bytes = await readOutput(join(root, folder, 'summary.sigstore')); bundle = { file: 'summary.sigstore', sha256: sha256(bytes), bytes: bytes.length }; } catch { /* Unsigned local output has no bundle. */ }
      const described = brief ? { results: [] } : await describeItems([{ status: 'ok', scanKey: checked.summary.scanKey, summaryPath,
        sarifPaths: (checked.summary.sarif ?? []).map(record => join(root, folder, record.path)), label: undefined }],
      { readOutput, readSummary, readFindings, sourceRequested: undefined });
      results.push(...described.results.map(row => ({ ...row, name: checked.summary.scanKey })));
      if (described.archive) entries.push(...described.archive.entries.map(entry => ({ ...entry, item: '.', label: checked.summary.scanKey })));
      keys.push({ key: checked.summary.scanKey, folder, summary: { file: 'summary.json', sha256: sha256(wire), bytes: wire.length },
        sarif: files, ...(bundle ? { bundle } : {}), label: checked.summary.label, coverage: checked.summary.coverage });
    } catch (error) {
      problems.push({ folder, reason: 'Incomplete or unverifiable key folder: ' + (error.message ?? 'unreadable') });
    }
  }
  return { status: 'read', keys, problems, results,
    archive: entries.length ? { format: 'aih-workbench-local-scan/1', entries, unscanned: [] } : undefined };
}

/** The listing of several retained output folders in one process: each folder's keys and problems, read once. */
export async function scanRetainedMany({ outDirs, brief = true }) {
  if (!Array.isArray(outDirs) || outDirs.length > 500) throw new Error('Choose up to 500 retained Scan output folders.');
  const runs = [];
  for (const outDir of outDirs) {
    try { const { keys, problems } = await scanRetained({ outDir, brief }); runs.push({ outDir, keys, problems }); }
    catch (error) { runs.push({ outDir, keys: [], problems: [{ reason: error.message ?? 'unreadable' }] }); }
  }
  return { status: 'read', runs };
}
