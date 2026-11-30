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

const loopback = hostname => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

/**
 * The advisory service the live check would call: Scan's own OSV address, or the one the operator configured.
 * A configured address must be https, except for a loopback host; anything else is refused instead of used.
 */
export function advisoryEndpoint() {
  const value = process.env.AIH_APPROVED_ADVISORY_ENDPOINT;
  if (value == null || value === '') return {};
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:' && loopback(url.hostname)) && !url.username && !url.password) return { endpoint: value, origin: url.origin };
  } catch { /* Refused below. */ }
  return { refused: 'The configured advisory service is not an https address (plain http is allowed only for a loopback host).' };
}

/** The address Scan's own check uses when none is configured: the package's export when it has one, else OSV's documented address. */
export async function defaultAdvisoryOrigin() {
  const { osvEndpoint } = await import('@aihq/scan/read');
  return new URL(typeof osvEndpoint === 'string' ? osvEndpoint : 'https://api.osv.dev').origin;
}

/** Where a live check would send dependency names and versions, said before anyone confirms. */
export async function scanAdvisoryEndpoint() {
  const configured = advisoryEndpoint();
  if (configured.refused) return { status: 'refused', custom: true, reason: configured.refused };
  return { status: 'ok', custom: Boolean(configured.endpoint), origin: configured.origin ?? await defaultAdvisoryOrigin() };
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
  const where = advisoryEndpoint();
  if (where.refused) return { ...base, submitted: false, status: 'refused', reason: where.refused, results: [] };
  const internalScopes = (process.env.AIH_APPROVED_INTERNAL_NPM_SCOPES ?? '').split(',').map(scope => scope.trim()).filter(Boolean);
  const result = await checkAdvisories(dependencies, { internalScopes, signal: AbortSignal.timeout(20_000), ...(where.endpoint ? { endpoint: where.endpoint } : {}) });
  if (result.status !== 'ok') return { ...base, submitted: false, status: result.status, reason: result.reason ?? 'The advisory check did not run.', results: [] };
  return { ...base, submitted: true, sentTo: where.origin ?? await defaultAdvisoryOrigin(), checkedAt: result.checkedAt, results: result.results };
}
