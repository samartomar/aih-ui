import { createHash } from 'node:crypto';
import { readVersionInputs } from '../../src/approved/version-inputs.js';
import { checkedRules } from './policy-rules.mjs';

export const recordFormat = 'aih-workbench-policy-record/1';
export const packageFormat = 'aih-workbench-policy-package/1';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\0-\x08\x0b-\x1f]/.test(value);
const optional = (value, limit) => value === undefined || value === '' || text(value, limit);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const itemIs = value => typeof value === 'string' && /^[a-f0-9]{64}\/[^\0-\x1f]{1,512}$/.test(value);
const names = ['core', 'catalog', 'scan'];

// A record sits beside the Core policy in the same commit and names its exact bytes.
export const recordPathFor = policyPath => policyPath.replace(/\.json$/, '.record.json');

function checkedNotes(value = []) {
  if (!Array.isArray(value) || value.length > 200) return null;
  const notes = [];
  for (const row of value) {
    if (!plain(row) || !itemIs(row.item) || !digest.test(row.summarySha256 ?? '') || !text(row.scanKey, 80) ||
      !Number.isSafeInteger(row.revision) || row.revision < 1 || !text(row.finding, 2048) || !text(row.owner, 1000) ||
      !text(row.reviewer, 1000) || !text(row.reason, 1000) || !['false-alarm', 'accepted-risk'].includes(row.disposition) ||
      !text(row.recordedAt, 32) || !text(row.id, 100) ||
      !optional(row.conditions, 1000) || !optional(row.gaps, 1000) || !optional(row.reviewBy, 10)) return null;
    notes.push({ id: row.id, item: row.item, scanKey: row.scanKey, revision: row.revision, summarySha256: row.summarySha256,
      finding: row.finding, owner: row.owner.trim(), reviewer: row.reviewer.trim(), reason: row.reason.trim(), disposition: row.disposition,
      recordedAt: row.recordedAt, ...(row.conditions && { conditions: row.conditions }), ...(row.gaps && { gaps: row.gaps }),
      ...(row.reviewBy && { reviewBy: row.reviewBy }) });
  }
  return notes.sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

function checkedArtifacts(value = []) {
  if (!Array.isArray(value) || value.length > 16 || value.some(row => !plain(row) || !text(row.name, 200) || /[/\\]/.test(row.name) ||
    !['artifact', 'evidence'].includes(row.kind) || !digest.test(row.sha256 ?? ''))) return null;
  return value.map(({ name, kind, sha256: identity }) => ({ name, kind, sha256: identity }));
}

// Checks the author's statement about a proposal. Verified identity and evidence come from this host.
export function checkedReview(value) {
  const notes = checkedNotes(value?.notes), artifacts = checkedArtifacts(value?.artifacts);
  if (!plain(value) || !notes || !artifacts || !text(value.accountable, 160) || !optional(value.contact, 160) ||
    !optional(value.label, 80) || !optional(value.policyRepository, 300)) return null;
  return { accountable: value.accountable.trim(), contact: value.contact?.trim() || undefined, label: value.label?.trim() || undefined,
    policyRepository: value.policyRepository?.trim() || undefined, notes, artifacts };
}

function recordedSelection(selection) {
  const { organization, organizationId, clients, items, versions, versionInputs, allowPersonal, policyAuthoring, files } = selection;
  return { organization, ...(organizationId && { organizationId }), clients, items, versions,
    ...(versionInputs && { versionInputs }), ...(allowPersonal !== undefined && { allowPersonal }),
    files: (files ?? []).map(file => ({ name: file.name, sha256: sha256(file.text), allowUpdates: file.allowUpdates === true,
      ...(file.allowRemoval === true && { allowRemoval: true }) })),
    rules: policyAuthoring?.rules ?? [], mcp: policyAuthoring?.mcp ?? 'inherit' };
}

export function buildRecord({ policyText, policyPath, repository, selection, review, identity, catalog, sources, evidence }) {
  const policy = JSON.parse(policyText);
  return {
    format: recordFormat, ...(review.label && { label: review.label }),
    policy: { id: policy.id, path: policyPath, sha256: sha256(policyText) },
    organization: { name: selection.organization, id: policy.id, repository,
      accountable: { name: review.accountable, ...(review.contact && { contact: review.contact }) } },
    attribution: { preparedBy: { login: identity.login, id: identity.id } },
    selection: recordedSelection(selection), catalog, sources, evidence, notes: review.notes, artifacts: review.artifacts,
  };
}

// Names in a record are the author's statement. Only the account that opened the merged pull request can agree with one of them.
export function preparedByOf(record, publisher) {
  if (!record) return null;
  const { login, id } = record.attribution.preparedBy;
  return { login, status: publisher?.status === 'verified' && Number.isSafeInteger(publisher.openedBy?.id) && publisher.openedBy.id === id ? 'opened-the-merged-pull-request' : 'declared' };
}

// Returns null for anything this format does not describe. A record never carries authority.
export function readRecord(value) {
  if (!plain(value) || value.format !== recordFormat || !optional(value.label, 80) || !plain(value.policy) ||
    !digest.test(value.policy.sha256 ?? '') || !text(value.policy.id, 128) || !text(value.policy.path, 300) ||
    !plain(value.organization) || !text(value.organization.name, 100) || !text(value.organization.id, 128) ||
    !text(value.organization.repository, 300) || !text(value.organization.accountable?.name, 160) ||
    !optional(value.organization.accountable.contact, 160) || !text(value.attribution?.preparedBy?.login, 100) ||
    !Number.isSafeInteger(value.attribution.preparedBy.id)) return null;
  const selection = value.selection, notes = checkedNotes(value.notes), artifacts = checkedArtifacts(value.artifacts);
  const strings = (list, limit) => Array.isArray(list) && list.length <= limit && list.every(entry => text(entry, 600));
  if (!notes || !artifacts || !plain(selection) || !strings(selection.clients, 64) || !strings(selection.items, 256) ||
    !plain(selection.versions) || Object.entries(selection.versions).some(([name, version]) => !names.includes(name) || !text(version, 120)) ||
    !checkedRules(selection.rules) || !['inherit', 'grant', 'decline'].includes(selection.mcp)) return null;
  let versionInputs;
  try { versionInputs = readVersionInputs(selection.versionInputs ?? {}); } catch { return null; }
  if (!text(value.catalog?.repository, 512) || !commit.test(value.catalog.commit ?? '') ||
    !Array.isArray(value.sources) || value.sources.length > 256 || value.sources.some(row => !plain(row) || !text(row.framework, 128) || !Array.isArray(row.pins)) ||
    !Array.isArray(value.evidence) || value.evidence.length > 256 || value.evidence.some(row => !plain(row) || !itemIs(row.item) ||
      (row.summarySha256 !== undefined && !digest.test(row.summarySha256)))) return null;
  return { ...value, notes, artifacts, selection: { ...selection, versionInputs } };
}

export function parseRecord(bytes, policyText) {
  let value;
  try { value = readRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))); } catch { value = null; }
  if (!value) return { status: 'invalid' };
  if (value.policy.sha256 !== sha256(policyText)) return { status: 'policy-changed', record: value };
  return { status: 'matches-policy', record: value };
}

const stable = value => Array.isArray(value) ? value.map(stable) : plain(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const identityOf = value => sha256(JSON.stringify(stable(value)));

export function effectiveOf(selection) {
  const { organization, catalogPin, items, clients, itemClients, excludedItems, personalClients, files } = selection;
  const result = { organization, catalogPin, items: [...items].sort(), clients: [...clients].sort(), itemClients,
    excludedItems: [...(excludedItems ?? [])].sort(), personalClients: [...(personalClients ?? [])].sort(),
    files: (files ?? []).map(file => ({ name: file.name, sha256: sha256(file.text), clients: file.clients, ...(file.allowRemoval === true && { allowRemoval: true }) })) };
  return { sha256: identityOf(result), items: result.items, clients: result.clients, excludedItems: result.excludedItems };
}

export function buildPackage({ policyText, recordText, source, selection }) {
  const record = readRecord(JSON.parse(recordText));
  return { format: packageFormat,
    version: { label: record.label ?? null, policySha256: sha256(policyText), recordSha256: sha256(recordText) },
    ...(source && { source }), policy: policyText, record: recordText, effective: effectiveOf(selection),
    evidence: record.evidence.map(({ item, scanKey, revision, summarySha256 }) => ({ item, scanKey, revision, summarySha256 })) };
}

export function readPackage(value) {
  if (!plain(value) || value.format !== packageFormat || !plain(value.version) ||
    typeof value.policy !== 'string' || typeof value.record !== 'string' || !digest.test(value.effective?.sha256 ?? '') ||
    !Array.isArray(value.effective.items) || value.version.policySha256 !== sha256(value.policy) ||
    value.version.recordSha256 !== sha256(value.record)) return null;
  const parsed = parseRecord(Buffer.from(value.record), value.policy);
  return parsed.status === 'matches-policy' ? { policyText: value.policy, record: parsed.record, version: value.version, effective: value.effective, source: value.source } : null;
}

export function compareEvidence(recorded, current) {
  const now = new Map(current.map(row => [row.item, row]));
  return recorded.map(row => {
    const found = now.get(row.item);
    const status = !found || found.status !== 'read' ? row.status === found?.status ? 'same' : 'unavailable'
      : found.summarySha256 === row.summarySha256 ? 'same' : 'changed';
    return { item: row.item, status, recorded: row.summarySha256 ?? null, current: found?.summarySha256 ?? null };
  });
}

function difference(before, after, key) {
  const left = new Map(before.map(row => [key(row), row])), right = new Map(after.map(row => [key(row), row]));
  return { added: [...right].filter(([id]) => !left.has(id)).map(([, row]) => row),
    removed: [...left].filter(([id]) => !right.has(id)).map(([, row]) => row),
    changed: [...right].filter(([id, row]) => left.has(id) && JSON.stringify(stable(left.get(id))) !== JSON.stringify(stable(row)))
      .map(([id, row]) => ({ before: left.get(id), after: row })) };
}

const reviewersOf = record => [...new Set((record?.notes ?? []).map(note => note.reviewer))].sort();

export function compareRevisions(before, after) {
  const people = record => reviewersOf(record).map(name => ({ name }));
  return { before: before.commit, after: after.commit,
    entries: difference(before.policy?.entries ?? [], after.policy?.entries ?? [], row => row.id),
    publishers: [before.publisher, after.publisher],
    accountable: [before.record?.organization.accountable.name ?? null, after.record?.organization.accountable.name ?? null],
    preparedBy: [before.record?.attribution.preparedBy.login ?? null, after.record?.attribution.preparedBy.login ?? null],
    reviewers: difference(people(before.record), people(after.record), row => row.name),
    notes: difference(before.record?.notes ?? [], after.record?.notes ?? [], row => row.id),
    evidence: difference(before.record?.evidence ?? [], after.record?.evidence ?? [], row => row.item) };
}
