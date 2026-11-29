import { permittedPublicGit, publicGitReason } from './public-git.mjs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';

function inside(root, file) {
  const name = relative(root, file);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
}

const archiveFormat = 'aih-workbench-local-scan/1';
export function reportSource(source, requested) {
  const { path, ...pin } = source ?? {};
  if (pin.type === 'git' && requested?.type === 'git' && requested.ref) pin.ref = requested.ref;
  return pin;
}

const localDrive = path => process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path);
async function localPath(path, parent, directory) {
  if (typeof path !== 'string' || !isAbsolute(path) || !localDrive(path) || /[\x00-\x1f]/.test(path)) {
    throw Error('Choose an absolute path on a local drive.');
  }
  const root = await realpath(path);
  const item = await stat(root);
  if (!localDrive(root) || (directory ? !item.isDirectory() || inside(root, parent) : !item.isFile())) {
    throw Error(directory ? 'Choose a project folder outside the temporary output directory tree.' : 'Choose a local package tarball.');
  }
  return root;
}

async function scanRequest({ folder, source, items, kinds, tools }, parent) {
  const request = { format: 'aih-scan-request/1', mode: 'static', origin: 'local' };
  if (kinds?.length) request.kinds = kinds;
  if (tools?.length) request.tools = tools;
  if (Array.isArray(items) && items.length && items.length <= 64) {
    request.items = await Promise.all(items.map(async item => ({
      path: await localPath(item?.path, parent, true), ...(item.label ? { label: item.label } : {}),
      ...(item.executable ? { executable: item.executable } : {}),
    })));
    return request;
  }
  const supplied = source ?? { type: 'folder', path: folder };
  let selected;
  switch (supplied.type) {
    case 'folder':
    case 'npm-file':
      selected = { type: supplied.type, path: await localPath(supplied.path, parent, supplied.type === 'folder') };
      break;
    case 'git':
      if (!permittedPublicGit(supplied.repo)) throw Error(publicGitReason);
      selected = { type: 'git', repo: supplied.repo,
        ...(supplied.ref ? { ref: supplied.ref } : {}), ...(supplied.path ? { path: supplied.path } : {}),
        ...(supplied.kind ? { kind: supplied.kind } : {}) };
      break;
    case 'npm':
      selected = { type: 'npm', package: supplied.package, version: supplied.version, kind: 'mcp' };
      break;
    case 'remote': {
      const url = new URL(supplied.url);
      if (url.username || url.password || url.search || url.hash) throw Error('Use an MCP URL without credentials, query, or fragment.');
      selected = { type: 'remote', url: supplied.url, kind: 'mcp' };
      break;
    }
    default:
      throw Error('Choose a supported Scan source.');
  }
  request.source = { format: 'aih-scan-source/1', ...selected };
  if (selected.type === 'git' || selected.type === 'npm') request.origin = 'published';
  return request;
}

export async function repositoryScan(input) {
  const [{ scan }, { readSummary, readFindings }] = await Promise.all([import('@aihq/scan/host'), import('@aihq/scan/read')]);
  const parent = await realpath(tmpdir());
  let request;
  try { request = await scanRequest(input, parent); }
  catch (error) { return { status: 'refused', reason: error.code ? 'The local Scan source could not be opened.' : error.message, results: [] }; }
  const temp = await mkdtemp(join(parent, 'aih-ui-scan-'));
  const outDir = join(temp, 'report');
  try {
    const run = await scan(request, { outDir });
    const results = [];
    const entries = [], unscanned = [];
    let archiveBytes = 0;
    async function readOutput(path) {
      const file = await realpath(path);
      if (!inside(outDir, file)) throw Error('Scan returned an unexpected output file.');
      return readFile(file);
    }
    for (const item of run.results ?? []) {
      const name = item.label ?? item.source?.item ?? item.scanKey ?? '.';
      const source = reportSource(item.source, request.source);
      if (item.status !== 'ok') {
        const reason = item.detail || item.reason;
        results.push({ name, status: item.status, reason, kind: item.kind, source });
        unscanned.push({ item: item.source?.item ?? '.', reason });
        continue;
      }
      const wire = await readOutput(item.summaryPath);
      const checked = readSummary(wire);
      if (checked.status !== 'ok') {
        results.push({ name, status: 'unreadable', reason: 'Scan returned an unreadable summary.' });
        continue;
      }
      const findings = [];
      const sarifTexts = [];
      const findingProblems = [];
      for (const path of item.sarifPaths ?? []) {
        const bytes = await readOutput(path);
        const result = await readFindings(checked.summary, bytes, checked.summary.scanKey);
        if (result.status !== 'ok') findingProblems.push(result.reason ?? result.status);
        else {
          findings.push(...result.findings);
          sarifTexts.push(bytes.toString('utf8'));
          archiveBytes += bytes.length;
        }
      }
      archiveBytes += wire.length;
      entries.push({ item: item.source?.item ?? '.', label: item.label, summaryText: wire.toString('utf8'), sarifTexts });
      results.push({ name, kind: item.kind, status: 'assessed', label: checked.summary.label, coverage: checked.summary.coverage,
        notes: item.notes, source, summary: checked.summary, findings, findingProblems });
    }
    const archive = entries.length && archiveBytes <= 12 * 1024 * 1024
      ? { format: archiveFormat, entries, unscanned } : undefined;
    return { status: run.status, reason: run.detail || run.reason, results, archive, rollup: run.rollup,
      acquisition: run.acquisition, mode: 'static', origin: request.origin };
  } finally {
    await rm(temp, {recursive:true, force:true});
  }
}
