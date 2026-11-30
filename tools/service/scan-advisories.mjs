import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const KEY = /^git-sha(?:1-[a-f0-9]{40}|256-[a-f0-9]{64})$/;

async function readSummaryFile(outDir, folder) {
  const root = await realpath(outDir);
  const file = await realpath(join(root, folder, 'summary.json'));
  const name = relative(root, file);
  if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) throw new Error('outside');
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size > 2 * 1024 * 1024) throw new Error('large');
    const bytes = Buffer.alloc(size);
    await handle.read(bytes, 0, size, 0);
    return bytes;
  } finally { await handle.close(); }
}

/** The advisory service an organization may point Scan's live check at; the public OSV service by default. */
export function advisoryEndpoint() {
  const value = process.env.AIH_APPROVED_ADVISORY_ENDPOINT;
  return typeof value === 'string' && /^https?:\/\//.test(value) ? { endpoint: value } : {};
}

/**
 * Lists a retained assessment's declared dependencies and, only when asked, checks them live.
 * Published content may be checked once the person confirms. Private content (a local folder or
 * tarball) sends nothing unless the person also names that choice.
 */
export async function scanAdvisories({ outDir, key, includePrivate, confirmed }) {
  if (!isAbsolute(outDir ?? '') || !KEY.test(key ?? '')) return { status: 'invalid', reason: 'Choose a retained assessment.' };
  const [{ readSummary, checkAdvisories }] = await Promise.all([import('@aihq/scan/read')]);
  const checked = readSummary(await readSummaryFile(outDir, key));
  if (checked.status !== 'ok') return { status: 'invalid', reason: 'Scan could not read the retained summary.' };
  const { summary } = checked;
  const dependencies = summary.dependencies ?? [];
  const published = summary.origin === 'published';
  const base = { status: 'ok', scanKey: summary.scanKey, origin: summary.origin, private: !published, declared: dependencies.length };
  if (!dependencies.length) return { ...base, submitted: false, results: [], reason: 'This assessment declares no dependencies.' };
  const permitted = confirmed === true && (published || includePrivate === true);
  if (!permitted) {
    const reason = published ? 'Live lookup not requested' : 'Private content: nothing was sent';
    return { ...base, submitted: false, results: dependencies.map(dependency => ({ ...dependency, state: 'not-checked', reason })) };
  }
  const internalScopes = (process.env.AIH_APPROVED_INTERNAL_NPM_SCOPES ?? '').split(',').map(scope => scope.trim()).filter(Boolean);
  const result = await checkAdvisories(dependencies, { internalScopes, signal: AbortSignal.timeout(20_000), ...advisoryEndpoint() });
  if (result.status !== 'ok') return { ...base, submitted: false, status: result.status, reason: result.reason ?? 'The advisory check did not run.', results: [] };
  return { ...base, submitted: true, checkedAt: result.checkedAt, results: result.results };
}
