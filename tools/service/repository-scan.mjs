import { permittedPublicGit, publicGitReason } from './public-git.mjs';
import { checkRefs, optionLike, resourceLimitReason, runScanCommand } from './scan-run.mjs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';

function inside(root, file) {
  const name = relative(root, file);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
}

// An npm name, optionally scoped: lower case, no spaces, never starting with a dash.
const NPM_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]{0,213}\/)?[a-z0-9~][a-z0-9._~-]{0,213}$/;
const archiveFormat = 'aih-workbench-local-scan/1';
export function reportSource(source, requested) {
  const { path, ...pin } = source ?? {};
  if (pin.type === 'git' && requested?.type === 'git' && requested.ref) pin.ref = requested.ref;
  return pin;
}

const localDrive = path => process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path);
export async function localPath(path, parent, directory) {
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

async function scanRequest({ folder, source, items, kinds, tools, mode }, parent) {
  const request = { format: 'aih-scan-request/1', mode: mode === 'ai' ? 'ai' : 'static', origin: 'local' };
  if ([...(kinds ?? []), ...(tools ?? [])].some(optionLike)) throw Error('A kind or tool name cannot begin with a dash.');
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
      if (optionLike(supplied.ref) || optionLike(supplied.kind)) throw Error('A Git ref or kind cannot begin with a dash.');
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

async function localTarget(path, parent, directory) {
  return { type: directory ? 'folder' : 'npm-file', path: await localPath(path, parent, directory) };
}

/** Reviewed descriptors for a request that names several targets. */
export async function targetList(targets, parent) {
  if (!Array.isArray(targets) || !targets.length || targets.length > 16) throw Error('Choose between one and 16 targets.');
  return Promise.all(targets.map(async target => {
    switch (target?.type) {
      case 'folder': return localTarget(target.path, parent, true);
      case 'npm-file': return localTarget(target.path, parent, false);
      case 'git':
        if (!permittedPublicGit(target.repo)) throw Error(publicGitReason);
        return { type: 'git', repo: target.repo, ...(target.ref ? { ref: String(target.ref) } : {}) };
      case 'npm':
        if (typeof target.package !== 'string' || typeof target.version !== 'string' || !NPM_NAME.test(target.package) ||
          !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(target.version)) throw Error('Use a package name and an exact version.');
        return { type: 'npm', package: target.package, version: target.version };
      case 'remote': {
        const url = new URL(target.url);
        if (url.username || url.password || url.search || url.hash) throw Error('Use an MCP URL without credentials, query, or fragment.');
        return { type: 'remote', url: target.url };
      }
      default: throw Error('Choose a supported Scan source.');
    }
  }));
}

/** The analyzers a result's summary records: tool, version, mode, outcome and the reason a tool did not run. */
export function analyzersOf(summary) {
  return (summary?.tools ?? []).map(tool => ({ tool: tool.tool, version: tool.version, mode: tool.mode, outcome: tool.result,
    ...(tool.reason ? { reason: tool.reason } : {}), ...(tool.ai ? { ai: tool.ai } : {}) }));
}

export async function describeItems(items, { readOutput, readSummary, readFindings, sourceRequested }) {
  const results = [], entries = [], unscanned = [];
  let archiveBytes = 0;
  for (const item of items) {
    const name = item.label ?? item.source?.item ?? item.scanKey ?? '.';
    const source = reportSource(item.source, sourceRequested);
    if (item.status !== 'ok') {
      const reason = item.detail || item.reason;
      results.push({ name, status: item.status, reason, code: item.reason, kind: item.kind, source,
        ...(resourceLimitReason(item.reason) ? { resourceLimit: true } : {}), ...(item.target ? { target: item.target } : {}) });
      unscanned.push({ item: item.source?.item ?? '.', reason });
      continue;
    }
    const wire = await readOutput(item.summaryPath);
    const checked = readSummary(wire);
    if (checked.status !== 'ok') {
      results.push({ name, status: 'unreadable', reason: 'Scan returned an unreadable summary.' });
      continue;
    }
    const findings = [], sarifTexts = [], findingProblems = [];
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
      notes: item.notes, source, summary: checked.summary, findings, findingProblems, scanKey: checked.summary.scanKey,
      analyzers: analyzersOf(checked.summary), ...(item.target ? { target: item.target } : {}) });
  }
  return { results, archive: entries.length && archiveBytes <= 12 * 1024 * 1024
    ? { format: archiveFormat, entries, unscanned } : undefined };
}

export async function repositoryScan(input) {
  const [{ scan }, { readSummary, readFindings }] = await Promise.all([import('@aihq/scan/host'), import('@aihq/scan/read')]);
  const parent = await realpath(tmpdir());
  const mode = input?.mode === 'ai' ? 'ai' : 'static';
  if (mode === 'ai' && input.aiConsent !== true) {
    return { status: 'refused', reason: 'AI mode sends the scanned content to the AI provider configured for SkillSpector. Confirm it first.', results: [] };
  }
  const durable = typeof input?.outDir === 'string' && isAbsolute(input.outDir);
  const several = Array.isArray(input?.targets);
  let request, targets;
  try {
    if (several) {
      targets = await targetList(input.targets, parent);
      checkRefs(targets);
      if ([...(input.kinds ?? []), ...(input.tools ?? [])].some(optionLike)) throw Error('A kind or tool name cannot begin with a dash.');
    }
    else request = await scanRequest(input, parent);
  } catch (error) { return { status: 'refused', reason: error.code ? 'The local Scan source could not be opened.' : error.message, results: [] }; }
  const temp = durable ? null : await mkdtemp(join(parent, 'aih-ui-scan-'));
  const outDir = durable ? input.outDir : join(temp, 'report');
  try {
    const published = several ? targets.every(target => ['git', 'npm'].includes(target.type)) : request.origin === 'published';
    const origin = published ? 'published' : 'local';
    let run, items, extra = {};
    if (several) {
      const executed = await runScanCommand(targets, outDir, { kinds: input.kinds, tools: input.tools, mode, origin });
      const document = executed.document;
      if (!document || !Array.isArray(document.targets)) {
        return { status: 'refused', reason: executed.notices || 'Scan could not complete this run.', results: [], origin, mode };
      }
      items = document.targets.flatMap((target, index) => target.results?.length
        ? target.results.map(result => ({ ...result, target: index + 1 }))
        : [{ status: target.status === 'cancelled' ? 'cancelled' : 'refused', reason: target.reason ?? 'refused', detail: target.detail,
          source: { type: targets[index].type, item: '.' }, label: 'Target ' + (index + 1), target: index + 1 }]);
      run = { status: document.status };
      extra = { rollups: document.targets.map((target, index) => ({ target: index + 1, ...(target.rollup ?? {}), status: target.status,
        acquisition: target.acquisition })),
        ai: document.targets.find(target => target.ai)?.ai,
        targets: targets.map((target, index) => ({ target: index + 1, type: target.type })) };
    } else {
      run = await scan(request, { outDir });
      items = run.results ?? [];
      extra = { rollup: run.rollup, acquisition: run.acquisition, ai: run.ai };
    }
    async function readOutput(path) {
      const file = await realpath(path);
      if (!inside(await realpath(outDir), file)) throw Error('Scan returned an unexpected output file.');
      return readFile(file);
    }
    const { archive, results } = await describeItems(items, { readOutput, readSummary, readFindings, sourceRequested: request?.source });
    return { status: run.status, reason: run.detail || run.reason, results, archive, ...extra, mode, origin: request?.origin ?? origin };
  } finally {
    if (temp) await rm(temp, {recursive:true, force:true});
  }
}
