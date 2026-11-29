// The Node side of the V9 report presentation: loads the installed @aihq/core
// public snapshot data interface and binds it to the Workbench renderer.
// Only the package's own export map is followed; no private dist path is named here.
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createReportRenderer } from '../../src/report/render.js';

/** The installed @aihq/core package root, searched like Node does: node_modules upward from `fromDir`. */
export function findCorePackage(fromDir) {
  for (let dir = resolve(fromDir); ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', '@aihq', 'core', 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      if (pkg.name === '@aihq/core') return { root: dirname(manifest), version: pkg.version, exports: pkg.exports ?? {}, cli: pkg.bin?.aih };
    }
    if (dirname(dir) === dir) return null;
  }
}

// The ESM entry an export-map subpath names, or null when the package does not export it.
function exportedModule(core, subpath) {
  const entry = core.exports[subpath];
  const target = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
  return typeof target === 'string' ? pathToFileURL(join(core.root, target)).href : null;
}

function unwrapSnapshot(result, field) {
  if (result.status === 'ok') return result[field];
  const code = result.status === 'unsupported-version' ? 'SCHEMA_UNSUPPORTED' : 'INPUT_INVALID';
  const message = result.problems?.map(problem => problem.message).join(' ') || 'Core refused the snapshot.';
  throw Object.assign(new Error(message), { code });
}

/** The public report functions from the installation that `fromDir` resolves to, with its version. */
export async function loadCoreReport(fromDir) {
  const core = findCorePackage(fromDir);
  if (!core) throw new Error(`@aihq/core is not installed for ${resolve(fromDir)}; run from a consumer that installs it, or pass --consumer <dir>.`);
  const legacy = exportedModule(core, './report');
  const url = legacy ?? exportedModule(core, './contracts');
  if (!url) throw new Error(`@aihq/core ${core.version} does not export report data functions.`);
  const data = await import(url);
  for (const name of ['importSnapshot', 'exportSnapshot', 'validateSnapshot']) {
    if (typeof data[name] !== 'function') throw new Error(`@aihq/core ${core.version} does not publish ${name}.`);
  }
  const snapshotData = legacy ? data : {
    createReport: typeof data.createReport === 'function' ? input => unwrapSnapshot(data.createReport(input), 'snapshot') : null,
    importSnapshot: input => unwrapSnapshot(data.importSnapshot(input), 'snapshot'),
    exportSnapshot: snapshot => unwrapSnapshot(data.exportSnapshot(snapshot), 'json'),
    validateSnapshot: value => data.validateSnapshot(value),
  };
  return { data: snapshotData, version: core.version, root: core.root };
}

export async function projectReportClaims(fromDir, text) {
  const core = findCorePackage(fromDir);
  const entry = core && (exportedModule(core, './report') ?? exportedModule(core, './contracts'));
  if (!entry) throw new Error('The installed Core does not publish a claim-set reader.');
  const { readClaimSet, projectClaims } = await import(entry);
  if (typeof readClaimSet !== 'function' || typeof projectClaims !== 'function') throw new Error('The installed Core does not publish claim projection.');
  const read = readClaimSet(text);
  if (read.status === 'ok') return projectClaims(read.claimSet);
  if (read.valid === true) return { status: 'ok', projection: projectClaims(read.value ?? read.claimSet) };
  return { status: read.status ?? 'invalid', problems: read.problems, supported: read.supported };
}

const helpCommands = new Set(['inspect', 'validate', 'report', 'repair', 'export-ca', 'check-files', 'verify-client']);
export async function coreCommandHelp(fromDir, command) {
  if (!helpCommands.has(command)) return { status: 'invalid', reason: 'Choose a Core command from the list.' };
  const core = findCorePackage(fromDir);
  if (!core || typeof core.cli !== 'string') return { status: 'unavailable', reason: 'The installed Core has no aih command.' };
  const entry = resolve(core.root, core.cli);
  const path = relative(core.root, entry);
  if (!path || path.startsWith('..') || isAbsolute(path)) return { status: 'unavailable', reason: 'The Core command entry is unavailable.' };
  const { stdout } = await promisify(execFile)(process.execPath, [entry, command, '--help'], {
    cwd: fromDir, timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024,
  });
  return { status: 'ok', command, version: core.version, help: stdout.trim() };
}

/**
 * Core's own `./report/render`, only while the installed Core still exports it. It is read solely to show
 * that the relocated renderer draws the same bytes; nothing renders through it.
 */
export async function loadCoreRendererForComparison(fromDir) {
  const core = findCorePackage(fromDir);
  const url = core && exportedModule(core, './report/render');
  return url ? (await import(url)).renderReport : null;
}

/** The Workbench renderer bound to the installed Core's data interface. */
export async function loadReportRenderer(fromDir) {
  const report = await loadCoreReport(fromDir);
  return { ...report, renderReport: createReportRenderer(report.data) };
}

/** Acquire an offline Harness diagnostic for Core's report contract. */
export async function captureSnapshot(fromDir, renderer) {
  const core = findCorePackage(fromDir);
  const runtime = core && exportedModule(core, './harness/runtime');
  if (!runtime || typeof renderer.data.createReport !== 'function') throw new Error('Core does not publish diagnostic snapshot capture.');
  const { diagnose } = await import(runtime);
  if (typeof diagnose !== 'function') throw new Error('Core does not publish the report diagnostic.');
  const diagnostic = await diagnose({ requestId: randomUUID(), targets: ['node', 'git'], network: 'off' },
    { budgetMs: 5000 });
  const snapshot = renderer.data.createReport({
    diagnostic, producer: { name: '@aihq/core', version: renderer.version, revision: null },
    observedAt: new Date().toISOString(), acquisition: 'newly-acquired',
    redaction: { homePaths: [homedir()] },
  });
  return renderer.data.exportSnapshot(snapshot);
}

/** Core's limit on one snapshot document, in UTF-8 bytes (`importSnapshot` refuses anything larger). */
export const SNAPSHOT_MAX_BYTES = 2_097_152;

/**
 * Validate one snapshot document, then render it. Validation comes first and is Core's: `importSnapshot` parses,
 * bounds and validates the document (INPUT_INVALID or SCHEMA_UNSUPPORTED) and re-applies the privacy projection.
 * Answers { status: 'ok', html, snapshot } or { status: 'invalid', code, errors } and never throws for bad input.
 */
export function renderSnapshotText({ data, renderReport }, text, { mode = 'report', title } = {}) {
  let snapshot;
  try { snapshot = data.importSnapshot(text); } catch (error) {
    if (typeof error?.code === 'string') return { status: 'invalid', code: error.code, errors: [error.message] };
    throw error;
  }
  try {
    return { status: 'ok', snapshot, html: renderReport(snapshot, { mode, ...(title === undefined ? {} : { title }) }) };
  } catch (error) {
    if (error instanceof TypeError) return { status: 'invalid', code: 'OPTIONS_INVALID', errors: [error.message] };
    throw error;
  }
}
