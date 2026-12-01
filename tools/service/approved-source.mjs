import { createHash } from 'node:crypto';
import { open, readdir, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import * as catalogContracts from '@aihq/catalog/contracts';
import * as catalog from '@aihq/catalog/reader';
import * as scan from '@aihq/scan/read';
import { stable } from '../consumer/primitives.mjs';
import { assessmentRows } from './assessment-rows.mjs';
import { readCatalogSnapshot, unverifiedReason, verifiedSnapshot } from './catalog-snapshot.mjs';
import { readSignerList } from './signer-list.mjs';
import { readTrustRoot, verifyWithRoot } from './trust-root.mjs';

async function readBounded(path, limit) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const { size } = stat;
    if (!stat.isFile() || size > limit) throw new Error('Source is not a file within the size limit.');
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== size) throw new Error('Source changed while being read.');
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

function browseFingerprint(content) {
  const { schema, framework, ...inventory } = content;
  const formats = catalogContracts.formats;
  if (typeof schema !== 'string' || ![formats?.content, formats?.contentV020].includes(schema)) return undefined;
  // Local-source declarations have no independently pinned origin. An authored notice can accompany a pinned source.
  if (!inventory.sources.some(source => source.kind === 'git' || source.kind === 'npm') ||
      inventory.sources.some(source => source.kind === 'local')) return undefined;
  const { category, ...identity } = framework;
  // Catalog documents these two formats as differing only by the category field. Hash every other checked field.
  return createHash('sha256').update(stable({ framework: identity, ...inventory })).digest('hex');
}

export async function loadApprovedCatalog() {
  if (typeof catalog.readContent !== 'function' || !catalog.aihContent?.content) return { state: 'legacy' };
  const paths = process.env.AIH_APPROVED_CATALOG_CONTENT?.split(delimiter) ?? [];
  if (paths.some(path => !isAbsolute(path))) throw new Error('Configure absolute Catalog content paths.');
  const problems = [];
  const frameworks = new Map();
  const items = [];
  const records = new Map();
  function record(bytes, bundled = false) {
    const checked = catalog.readContent(bytes);
    if (checked.status !== 'ok') {
      problems.push(`Catalog refused a content document (${checked.status}).`);
      return;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (frameworks.has(sha256)) return sha256;
    const framework = checked.content.framework;
    if (bundled && [...frameworks.values()].some(value => value.frameworkId === framework.id)) return;
    frameworks.set(sha256, { id: sha256, frameworkId: framework.id, sha256, name: framework.name,
      category: framework.category, browseFingerprint: browseFingerprint(checked.content), state: 'ready' });
    records.set(sha256, { content: checked.content, bundled });
    for (const item of catalog.listItems(checked.content)) {
      items.push({ id: `${sha256}/${item.id}`, itemId: item.id, title: item.name ?? item.id, kind: item.kind,
        description: item.description, framework: sha256, frameworkName: framework.name, scanKey: item.scanKey,
        contentSha256: item.contentSha256,
        ...(item.requirements?.inputs ? { inputDefinitions: inputDefinitions(item) } : {}),
        ...(item.kind === 'ai-setup' && typeof item.aiSetup?.mcpItem === 'string' ? { mcpItem: item.aiSetup.mcpItem } : {}),
        ...(item.kind === 'ai-setup' && Array.isArray(item.aiSetup?.doNotRun?.[0]) ? { upstreamInstaller: item.aiSetup.doNotRun[0] } : {}) });
    }
    return sha256;
  }
  for (const [index, path] of paths.entries()) {
    let bytes;
    try { bytes = await readBounded(path, 8 * 1024 * 1024); }
    catch { problems.push(`Configured Catalog source ${index + 1} could not be read.`); continue; }
    record(bytes);
  }
  const inputRoot = process.env.AIH_APPROVED_CATALOG_INPUTS;
  let catalogPin;
  const pinnedDocuments = new Set();
  if (inputRoot) {
    try {
      if (!isAbsolute(inputRoot)) throw new Error('Configure an absolute Catalog inputs directory.');
      const snapshot = await readCatalogSnapshot(inputRoot, catalog.readContent);
      const verified = Boolean(verifiedSnapshot(inputRoot));
      if (verified) catalogPin = { repository: snapshot.data.repository, commit: snapshot.data.commit };
      else problems.push((unverifiedReason(inputRoot) ?? 'The prepared Catalog data was not checked against its Git commit.') + ' Plans carry no Catalog data pin.');
      for (const { bytes } of snapshot.records) {
        const digest = record(bytes);
        if (digest && verified) pinnedDocuments.add(digest);
      }
    } catch (error) {
      problems.push(error.code === 'CATALOG_INPUT_INVALID' ? error.message : 'The prepared Catalog data could not be read.');
    }
  }
  record(Buffer.from(JSON.stringify(catalog.aihContent.content)), true);
  return { state: 'read-only', frameworks: [...frameworks.values()], items, problems, catalogPin, records, pinnedDocuments };
}

export function inputDefinitions(item) {
  return Object.entries(item.requirements?.inputs ?? {}).map(([name, entry]) => ({
    name, required: entry.isRequired === true, secret: entry.isSecret === true, description: entry.description,
    hasDefault: entry.isSecret !== true && Object.hasOwn(entry, 'default'),
  }));
}

export async function approvedCatalog() {
  const { records, pinnedDocuments, ...published } = await loadApprovedCatalog();
  return published;
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const scanDirectory = () => process.env.AIH_APPROVED_SCAN_SUMMARIES;
const revisionDirectory = () => process.env.AIH_APPROVED_SCAN_REVISIONS;
const summaryLimit = 2 * 1024 * 1024;
const sarifLimit = 8 * 1024 * 1024;
const sarifPath = /^sarif\/[a-f0-9]{64}\.sarif$/;

async function readArtifact(directory, artifact, name, limit) {
  const root = await realpath(directory);
  const file = await realpath(join(directory, artifact, name));
  const path = relative(root, file);
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('The artifact is outside its configured source.');
  return readBounded(file, limit);
}

async function readSavedSummary(scanKey, revision) {
  const directory = revision == null ? scanDirectory() : revisionDirectory();
  if (!directory || !isAbsolute(directory)) return { status: 'unavailable', reason: 'No Scan summary source is configured.' };
  if (typeof scan.readSummary !== 'function') return { status: 'unavailable', reason: 'This Scan package does not publish a summary reader.' };
  if (typeof scanKey !== 'string' || !/^git-sha1:[a-f0-9]{40}$/.test(scanKey)) {
    return { status: 'no-key', reason: 'Catalog supplies no supported Scan key for this item.' };
  }
  const key = scanKey.replace(':', '-');
  const artifact = revision == null ? key : join(key, String(revision));
  let bytes;
  try { bytes = await readArtifact(directory, artifact, 'summary.json', summaryLimit); }
  catch (error) {
    return error.code === 'ENOENT' ? { status: 'missing', reason: 'No saved Scan summary for this Catalog key.' }
      : { status: 'failed', reason: 'The saved Scan summary could not be read.' };
  }
  const checked = scan.readSummary(bytes);
  if (checked.status !== 'ok') return { status: 'invalid', reason: `Scan refused the saved summary (${checked.status}).` };
  if (checked.summary.scanKey !== scanKey || (revision != null && checked.summary.revision !== revision)) {
    return { status: 'invalid', reason: 'The saved Scan summary has a different key or revision.' };
  }
  return { status: 'read', summary: checked.summary, directory, artifact, bytes, key };
}

export async function approvedAssessments({ items }) {
  const directory = scanDirectory();
  if (!directory || !isAbsolute(directory)) return { status: 'unavailable', reason: 'No Scan summary source is configured.' };
  if (typeof scan.readSummary !== 'function') return { status: 'unavailable', reason: 'This Scan package does not publish a summary reader.' };
  const assessments = await assessmentRows(items, readSavedSummary);
  return { status: 'read', checkedAt: new Date().toISOString(), assessments };
}

async function savedRevisions(scanKey) {
  if (!isAbsolute(revisionDirectory() ?? '') || !/^git-sha1:[a-f0-9]{40}$/.test(scanKey)) return [];
  try {
    const root = join(revisionDirectory(), scanKey.replace(':', '-'));
    const entries = await readdir(root, { withFileTypes: true });
    const revisions = entries.filter(entry => entry.isDirectory() && /^[1-9]\d{0,9}$/.test(entry.name))
      .map(entry => Number(entry.name)).sort((a, b) => b - a).slice(0, 100);
    return Promise.all(revisions.map(async revision => {
      const result = await readSavedSummary(scanKey, revision);
      return { revision, status: result.status, scannedAt: result.summary?.scannedAt, sha256: result.bytes && hash(result.bytes) };
    }));
  } catch { return []; }
}

async function releaseBaseline(itemId, scanKey, current, revisions) {
  const path = process.env.AIH_APPROVED_SCAN_BASELINES;
  if (!isAbsolute(path ?? '')) return { status: 'not-supplied' };
  try {
    const pins = JSON.parse(await readBounded(path, 2 * 1024 * 1024));
    const pin = Object.hasOwn(pins, itemId) ? pins[itemId] : null;
    if (!pin) return { status: 'not-supplied' };
    if (pin.scanKey !== scanKey || !Number.isSafeInteger(pin.revision) || pin.revision < 1 || !/^[a-f0-9]{64}$/.test(pin.sha256)) {
      return { status: 'invalid', reason: 'The configured baseline does not bind the selected Catalog item.' };
    }
    const saved = revisions.find(entry => entry.revision === pin.revision);
    const matching = saved?.sha256 === pin.sha256 || (current.revision === pin.revision && current.sha256 === pin.sha256);
    return { revision: pin.revision, sha256: pin.sha256, status: matching ? 'available' : 'unavailable',
      ...(matching ? {} : { reason: 'The configured baseline bytes could not be verified against the retained summary.' }) };
  } catch { return { status: 'unavailable', reason: 'The configured baseline source could not be read.' }; }
}

export async function approvedEvidence({ itemId, scanKey, revision, original, action }) {
  if (revision != null && (!Number.isSafeInteger(revision) || revision < 1)) return { status: 'invalid', reason: 'Choose a valid Scan revision.' };
  const selected = await readSavedSummary(scanKey, revision);
  if (selected.status !== 'read') return selected;
  const { summary, bytes } = selected;
  if (action) {
    if (hash(bytes) !== action.sha256) return { status: 'failed', reason: 'Read the current assessment before using this action.' };
    return evidenceAction(selected, action);
  }
  if (original) {
    if (hash(bytes) !== original.sha256) return { status: 'failed', reason: 'The selected Scan summary changed. Read it again to download the exact bytes.' };
    try {
      let output = bytes;
      if (original.file === 'summary.sigstore') output = await readArtifact(selected.directory, selected.artifact, original.file, summaryLimit);
      else if (original.file !== 'summary.json') {
        const record = summary.sarif.find(row => row.path === original.file);
        if (!record || !sarifPath.test(record.path)) throw new Error('Unknown Scan artifact.');
        output = await readArtifact(selected.directory, selected.artifact, record.path, sarifLimit);
        if (hash(output) !== record.sha256) throw new Error('The exact SARIF digest does not match.');
      }
      if (hash(output) !== original.fileSha256) throw new Error('The exact artifact digest does not match.');
      return { status: 'read', bytes: output.toString('base64') };
    } catch { return { status: 'failed', reason: 'The exact original Scan artifact is unavailable.' }; }
  }
  const [verification, findings, revisions] = await Promise.all([
    verifySummary(selected), readFindings(selected), savedRevisions(scanKey),
  ]);
  const sha256 = hash(bytes);
  const baseline = await releaseBaseline(itemId, scanKey, { revision: summary.revision, sha256 }, revisions);
  return {
    status: 'read', acquisition: 'supplied',
    // Trust under the operator's own root is shown as that. It never becomes the authentication that other places rely on.
    authentication: verification.signer?.trusted === true && !verification.trust?.root ? 'verified' : 'not-verified', verification,
    applicability: { status: 'not-checked', reason: 'The summary key matches the selected Catalog key. Source bytes and modes were not checked.' },
    assessment: { summary, findings: findings.rows, findingsStatus: findings.status, findingProblems: findings.problems },
    liveAdvisoriesAvailable: summary.origin === 'published' && !!summary.dependencies?.length && typeof scan.checkAdvisories === 'function',
    revision, revisions, baseline, sha256, originals: [{ file: 'summary.json', sha256 },
      ...(verification.bundleSha256 ? [{ file: 'summary.sigstore', sha256: verification.bundleSha256 }] : []), ...findings.originals],
  };
}

async function withdrawalOptions(key) {
  const directory = process.env.AIH_APPROVED_SCAN_WITHDRAWALS;
  if (!isAbsolute(directory ?? '')) return;
  let entries;
  try { entries = await readdir(join(directory, key), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const withdrawn = [], withdrawnBundle = [];
  for (const entry of entries.filter(row => row.isDirectory() && /^[a-z0-9-]{1,80}$/.test(row.name)).slice(0, 20)) {
    const artifact = join(key, entry.name);
    withdrawn.push(await readArtifact(directory, artifact, 'withdrawn.json', summaryLimit));
    withdrawnBundle.push(await readArtifact(directory, artifact, 'withdrawn.sigstore', summaryLimit));
  }
  return withdrawn.length ? { withdrawn, withdrawnBundle } : undefined;
}

const configuredSigners = () => readSignerList({ path: process.env.AIH_APPROVED_SCAN_SIGNERS, read: readBounded,
  defaults: async () => (await import('@aihq/scan/contracts')).defaultSigners });

async function signedEvidence({ directory, artifact, bytes, key }) {
  const signature = await readArtifact(directory, artifact, 'summary.sigstore', summaryLimit);
  let options;
  let withdrawalProblem;
  try { options = await withdrawalOptions(key); }
  catch { withdrawalProblem = 'A configured withdrawal artifact could not be read.'; }
  const trust = await configuredSigners();
  const root = await readTrustRoot({ path: process.env.AIH_APPROVED_SCAN_TRUST_ROOT, read: readBounded });
  const { result, note } = root ? await verifyWithRoot(scan, root, { bytes, signature, signers: trust.signers, options })
    : { result: await scan.verifySummary(bytes, signature, trust.signers, options) };
  return { result, bundleSha256: hash(signature), withdrawalProblem, trust: note ? { ...trust, root: note } : trust };
}

async function verifySummary(selected) {
  if (typeof scan.verifySummary !== 'function') return { status: 'unavailable', reason: 'Scan signature verification is unavailable.' };
  try {
    const { result, bundleSha256, withdrawalProblem, trust } = await signedEvidence(selected);
    const trustNote = { source: trust.source, listSha256: trust.listSha256, signerCount: trust.signerCount, ...(trust.problem ? { problem: trust.problem } : {}),
      ...(trust.root ? { root: trust.root } : {}) };
    return result.status === 'ok' ? { status: 'ok', verified: result.verified,
      signer: withdrawalProblem ? { ...result.signer, trusted: false } : result.signer, signedAt: result.signedAt,
      withdrawn: result.withdrawn, withdrawals: result.withdrawals, reason: withdrawalProblem ?? trust.problem,
      ...(withdrawalProblem ? { withdrawalUnreadable: true } : {}), bundleSha256, trust: trustNote }
      : { status: result.status, reason: result.reason, bundleSha256, trust: trustNote };
  } catch (error) {
    return error.code === 'ENOENT' ? { status: 'unavailable', reason: 'The Scan signature is missing.' }
      : { status: 'failed', reason: 'The Scan signature could not be checked.' };
  }
}

async function evidenceAction(selected, action) {
  if (action.kind === 'advisories') {
    if (selected.summary.origin !== 'published' || action.confirmed !== true || typeof scan.checkAdvisories !== 'function') {
      return { status: 'refused', reason: 'Live lookups require a published assessment and explicit consent.' };
    }
    const internalScopes = (process.env.AIH_APPROVED_INTERNAL_NPM_SCOPES ?? '').split(',').map(scope => scope.trim()).filter(Boolean);
    const { advisoryEndpoint, defaultAdvisoryOrigin } = await import('./scan-advisories.mjs');
    const where = advisoryEndpoint();
    if (where.refused) return { status: 'refused', reason: where.refused };
    const answer = await scan.checkAdvisories(selected.summary.dependencies ?? [], { internalScopes, signal: AbortSignal.timeout(20_000), ...(where.endpoint ? { endpoint: where.endpoint } : {}) });
    return { ...answer, sentTo: where.origin ?? await defaultAdvisoryOrigin() };
  }
  if (action.kind !== 'match') return { status: 'invalid', reason: 'Choose an evidence action.' };
  let assessment = selected.summary, rootNote;
  if (typeof scan.verifySummary === 'function') {
    const signed = await signedEvidence(selected).catch(() => null);
    // The note says which root was used, or why none could be, whether or not a signer was established.
    rootNote = signed?.trust.root;
    if (signed?.result?.status === 'ok' && !signed.withdrawalProblem) assessment = signed.result;
  }
  const matched = answer => rootNote ? { ...answer, trustRoot: rootNote } : answer;
  if (Array.isArray(action.files)) {
    if (typeof scan.matchScan !== 'function') return { status: 'unavailable', reason: 'Scan does not publish byte-inventory matching.' };
    const files = action.files.map(file => {
      const bytes = typeof file?.bytes === 'string' ? Buffer.from(file.bytes, 'base64') : null;
      if (!bytes || bytes.toString('base64') !== file.bytes) throw new Error('Manifest bytes must be base64.');
      return { path: file.path, mode: file.mode, bytes };
    });
    return matched(await scan.matchScan(assessment, files));
  }
  if (!isAbsolute(action.folder ?? '') || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(action.folder))) {
    return { status: 'invalid', reason: 'Choose an absolute path on a local drive.' };
  }
  const folder = await realpath(action.folder).catch(() => null);
  if (!folder || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(folder))) {
    return { status: 'invalid', reason: 'The local folder could not be opened.' };
  }
  const { matchScan } = await import('@aihq/scan/host');
  if (typeof matchScan !== 'function') return { status: 'unavailable', reason: 'Scan does not publish folder matching.' };
  return matched(await matchScan(assessment, folder));
}

async function readFindings({ directory, artifact, summary }) {
  const rows = [];
  const originals = [];
  const problems = [];
  if (typeof scan.readFindings !== 'function' || !summary.sarif?.length) return { status: 'unavailable', rows, originals, problems };
  for (const { path, sha256 } of summary.sarif) {
    if (!sarifPath.test(path)) { problems.push('Unsupported SARIF artifact name.'); continue; }
    try {
      const bytes = await readArtifact(directory, artifact, path, sarifLimit);
      const result = await scan.readFindings(summary, bytes, summary.scanKey);
      if (result.status !== 'ok') problems.push(result.reason ?? result.status);
      else {
        rows.push(...result.findings);
        originals.push({ file: path, sha256 });
      }
    } catch { problems.push('A referenced SARIF file could not be read.'); }
  }
  return { status: problems.length ? 'partial' : 'read', rows, originals, problems };
}
