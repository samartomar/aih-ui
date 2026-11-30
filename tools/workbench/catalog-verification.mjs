import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { catalogRepository, parseCatalogSnapshot } from '../service/catalog-snapshot.mjs';
import { loadPublic } from './local-packages.mjs';

const TIMEOUT = 60_000;
const documentPath = /^[a-z0-9-]+\/content\.json$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// The commit's own documents, read once per process for each commit and source. A failed read is never kept.
const reads = new Map();

/** A local clone an operator names, for hosts that cannot reach the Catalog repository. */
export function catalogClone(env = process.env) {
  const path = env.AIH_APPROVED_CATALOG_CLONE;
  if (path && !isAbsolute(path)) throw Error('AIH_APPROVED_CATALOG_CLONE must be an absolute folder.');
  return path || undefined;
}

async function readCommit(node, commit, clone, scratch) {
  const repository = clone ? pathToFileURL(resolve(clone)).href.replace(/\/$/, '') : catalogRepository;
  const outDir = await mkdtemp(join(scratch, 'aih-catalog-check-'));
  try {
    const result = await node.fetchSource({ kind: 'git', repository, ref: commit, subpath: 'data' },
      { outDir, timeoutMs: TIMEOUT, ...(clone && { fromUser: true }) });
    if (result.status !== 'ok' || result.source?.kind !== 'git' || result.source.commit !== commit ||
        result.source.repository !== repository || result.source.subpath !== 'data') return null;
    const documents = new Map();
    for (const file of result.files.filter(entry => documentPath.test(entry.path))) {
      if (!file.bytes) return null;
      documents.set('data/' + file.path, sha256(file.bytes));
    }
    return documents.size ? documents : null;
  } finally { await rm(outDir, { recursive: true, force: true }).catch(() => {}); }
}

function commitDocuments(consumer, node, commit, clone, scratch) {
  const key = JSON.stringify([resolve(consumer), clone ? resolve(clone) : null, commit]);
  if (!reads.has(key)) {
    const read = readCommit(node, commit, clone, scratch).catch(() => null);
    reads.set(key, read);
    read.then(documents => { if (!documents) reads.delete(key); });
  }
  return reads.get(key);
}

/**
 * Compares prepared Catalog inputs with the Git commit they name, document by document and both ways.
 * `verified` names what was checked and carries the one snapshot this host then uses for everything.
 * Every other status carries a reason and no snapshot.
 */
export async function verifyCatalogInputs({ consumer, directory, clone = catalogClone(), versions = {}, scratch = tmpdir() }) {
  let snapshot, data;
  try {
    const { api: reader } = await loadPublic(consumer, '@aihq/catalog', './reader', versions.catalog);
    snapshot = JSON.parse(await readFile(join(directory, 'public', 'catalog.json'), 'utf8'));
    ({ data } = parseCatalogSnapshot(snapshot, reader.readContent));
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'not-configured', reason: 'No prepared Catalog inputs are configured on this host.' };
    return { status: 'unreadable', reason: error.code === 'CATALOG_INPUT_INVALID' ? error.message : 'The prepared Catalog data could not be read.' };
  }
  const declared = { repository: data.repository, commit: data.commit };
  const source = clone ? 'local-clone' : 'catalog-repository';
  const failed = (status, reason) => ({ status, reason, declared, source });
  let node;
  try { ({ api: node } = await loadPublic(consumer, '@aihq/catalog', './node', versions.catalog)); }
  catch { return failed('unavailable', 'The installed Catalog package cannot read a Git commit, so the prepared Catalog data was not checked.'); }
  const expected = await commitDocuments(consumer, node, data.commit, clone, scratch);
  if (!expected) {
    return failed('unreachable', 'Commit ' + data.commit + ' could not be read from ' + (clone ? 'the configured local clone' : 'the Catalog repository') +
      ', so the prepared Catalog data was not checked against it.');
  }
  const held = new Map(data.files.map(file => [file.path, file.sha256]));
  const extra = [...held.keys()].filter(path => !expected.has(path));
  const missing = [...expected.keys()].filter(path => !held.has(path));
  const changed = [...held].filter(([path, digest]) => expected.has(path) && expected.get(path) !== digest).map(([path]) => path);
  if (extra.length || missing.length || changed.length) {
    const named = (label, paths) => paths.length ? label + ' ' + paths.slice(0, 3).join(', ') + (paths.length > 3 ? ' and ' + (paths.length - 3) + ' more' : '') : null;
    return failed('differs', 'The prepared Catalog data differs from commit ' + data.commit + ': ' +
      [named('changed', changed), named('extra', extra), named('missing', missing)].filter(Boolean).join('; ') + '.');
  }
  return { status: 'verified', declared, source, snapshot, checked: { ...declared, documents: expected.size, source } };
}

/** What a page may show: the outcome and what was checked, never the documents. */
export const verificationFacts = ({ status, reason, declared, source, checked } = {}) =>
  ({ status: status ?? 'not-configured', ...(reason && { reason }), ...(declared && { declared }), ...(source && { source }), ...(checked && { checked }) });
