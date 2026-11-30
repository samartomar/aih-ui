import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import * as catalogContracts from '@aihq/catalog/contracts';
import * as reader from '@aihq/catalog/reader';
import * as coreContracts from '@aihq/core/contracts';
import * as harness from '@aihq/core/harness';
import * as scanContracts from '@aihq/scan/contracts';
import * as scan from '@aihq/scan/read';
import { approvedEvidence, loadApprovedCatalog } from './approved-source.mjs';
import { readCatalogSnapshot, verifiedSnapshot } from './catalog-snapshot.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inputRoot = () => process.env.AIH_APPROVED_CATALOG_INPUTS ?? process.env.AIH_APPROVED_TOOL_CONSUMER;
const releaseTag = /^scan-catalog-results-[a-z0-9-]{1,120}$/;

// Published release indexes name the exact summary bytes each Scan evidence release carries.
async function releaseIndexes() {
  const root = process.env.AIH_APPROVED_SCAN_RELEASES;
  if (!isAbsolute(root ?? '')) return { status: 'not-supplied', releases: [] };
  let names;
  try { names = (await readdir(root, { withFileTypes: true })).filter(row => row.isDirectory() && releaseTag.test(row.name)).map(row => row.name).sort(); }
  catch { return { status: 'unavailable', reason: 'The Scan evidence release indexes could not be read.', releases: [] }; }
  const releases = [], bySummary = new Map();
  for (const tag of names.slice(-50)) {
    try {
      const path = join(root, tag, 'index.json');
      if ((await stat(path)).size > 16 * 1024 * 1024) throw Error('size');
      const bytes = await readFile(path);
      const index = JSON.parse(bytes);
      if (index.releaseTag !== tag || typeof index.repository !== 'string' || !Array.isArray(index.records)) throw Error('format');
      for (const row of index.records) {
        if (typeof row?.scanKey === 'string' && Number.isSafeInteger(row.revision) && /^[a-f0-9]{64}$/.test(row.summary?.sha256 ?? '')) {
          bySummary.set(JSON.stringify([row.scanKey, row.revision, row.summary.sha256]), tag);
        }
      }
      releases.push({ tag, repository: index.repository, indexSha256: hash(bytes), records: index.records.length });
    } catch { releases.push({ tag, status: 'unreadable' }); }
  }
  return { status: 'read', releases, bySummary };
}

// The exact assessment each item has now, and the release index that lists those bytes.
export async function policyEvidence({ items }) {
  const { status: releaseStatus, bySummary } = await releaseIndexes();
  const rows = [];
  for (let offset = 0; offset < items.length; offset += 8) {
    rows.push(...await Promise.all(items.slice(offset, offset + 8).map(async ({ id, scanKey }) => {
      const read = await approvedEvidence({ itemId: id, scanKey }).catch(() => ({ status: 'failed' }));
      if (read.status !== 'read') return { item: id, scanKey, status: read.status, reason: read.reason };
      const { summary } = read.assessment;
      const release = bySummary?.get(JSON.stringify([scanKey, summary.revision, read.sha256])) ?? null;
      return { item: id, scanKey, status: 'read', revision: summary.revision, summarySha256: read.sha256, label: summary.label ?? summary.verdict,
        coverage: summary.coverage, scannedAt: summary.scannedAt, findings: read.assessment.findings.length,
        // The operator's own trust root establishes neither the publisher nor its trust for anyone else.
        publisher: read.verification.trust?.root ? null : read.verification.signer?.subject ?? read.verification.signer?.identity ?? null,
        trusted: !read.verification.trust?.root && read.verification.signer?.trusted === true, authentication: read.authentication, signerTrust: read.verification.trust ?? null,
        release, releaseStatus: release ? 'indexed' : releaseStatus === 'read' ? 'not-indexed' : releaseStatus };
    })));
  }
  return { evidence: rows };
}

export async function inputIdentities() {
  const [catalog, { bySummary, ...release }] = await Promise.all([loadApprovedCatalog(), releaseIndexes()]);
  const sources = [...(catalog.records ?? [])].filter(([digest]) => catalog.pinnedDocuments.has(digest)).map(([sha256, { content }]) => ({
    framework: content.framework.id, sha256, schema: content.schema,
    pins: content.sources.map(({ id, kind, repository, commit, package: name, version }) => ({ id, kind,
      ...(repository && { repository }), ...(commit && { commit }), ...(name && { package: name }), ...(version && { version }) })) }));
  const profiles = Object.entries(catalogContracts.toolProfiles ?? {}).flatMap(([id, text]) => {
    const read = reader.readToolProfile(Buffer.from(text));
    return read.status === 'ok' ? [{ id, version: read.profile.version, sha256: hash(Buffer.from(text)) }] : [];
  });
  const readable = release.releases.filter(row => row.indexSha256);
  return { catalogPin: catalog.catalogPin ?? null, sources, profiles,
    scanRelease: { ...release, latest: readable.at(-1) ?? null } };
}

const everyone = ['admin', 'enterprise', 'individual'];
const row = (id, values) => ({ id, roles: everyone, ...values });
const outcome = (problems, encountered, supported) => problems.length
  ? { status: encountered.some(value => !supported.includes(value)) ? 'unsupported' : 'mismatched', reason: problems[0] } : { status: 'supported' };

// Every row runs the consuming package's public reader on what the producing package supplies here.
// Package versions alone never establish compatibility.
export async function contractMatrix({ versions }) {
  const name = key => ({ package: '@aihq/' + key, version: versions?.[key] ?? null });
  const { formats } = catalogContracts;
  const root = inputRoot();
  const rows = [];
  let documents = [], data, snapshotProblem;
  try {
    const held = verifiedSnapshot(root);
    ({ data, documents } = held ?? JSON.parse(await readFile(join(root, 'public', 'catalog.json'), 'utf8')));
    if (!held) data = undefined;
    await readCatalogSnapshot(root, reader.readContent);
  } catch (error) { snapshotProblem = error.code === 'CATALOG_INPUT_INVALID' ? error.message : 'The prepared Catalog data could not be read.'; }
  const contents = [];
  {
    const supported = [formats.content, formats.contentV020].filter(Boolean), encountered = new Set(), problems = [];
    for (const text of documents ?? []) {
      let schema;
      try { schema = JSON.parse(text).schema; } catch { /* Reported by the reader below. */ }
      if (schema) encountered.add(schema);
      const read = reader.readContent(Buffer.from(text));
      if (read.status === 'ok') contents.push(read.content);
      else problems.push('Catalog reads no ' + (schema ?? 'unnamed') + ' document (' + read.status + ').');
    }
    if (snapshotProblem) problems.push(snapshotProblem);
    rows.push(row('catalog-content', { format: formats.content, producer: { package: 'Catalog data', version: data?.commit ?? null }, consumer: name('catalog'),
      supported, encountered: [...encountered], capability: 'Catalog selection and placement plans', ...outcome(problems, [...encountered], supported) }));
  }
  {
    const known = new Set(harness.listTools().tools.map(tool => tool.id)), encountered = new Set(), problems = [];
    for (const [id, text] of Object.entries(catalogContracts.toolProfiles ?? {})) {
      const read = reader.readToolProfile(Buffer.from(text));
      if (read.status !== 'ok') problems.push('Catalog could not read its ' + id + ' tool profile.');
      else { encountered.add(read.profile.schema); if (!known.has(id)) problems.push('Core publishes no client for the ' + id + ' tool profile.'); }
    }
    rows.push(row('tool-profile', { format: formats.toolProfile, producer: name('catalog'), consumer: name('core'), supported: [formats.toolProfile],
      encountered: [...encountered], capability: 'Placement for each CLI target', ...outcome(problems, [...encountered].filter(Boolean), [formats.toolProfile]) }));
  }
  {
    const schema = 'urn:aihq:core:plan-request:0.1.0', problems = [];
    let encountered = [];
    const profile = reader.readToolProfile(Buffer.from(catalogContracts.toolProfiles['claude-code'] ?? '')).profile;
    const content = contents.find(entry => entry.items.some(item => item.kind === 'skill' && reader.availability(item, profile).available));
    const item = content?.items.find(entry => entry.kind === 'skill' && reader.availability(entry, profile).available);
    const plan = item && reader.planInstall([item.id], contents, [profile], { scope: 'project', data: data ? { repository: data.repository, commit: data.commit } : null });
    if (plan?.status !== 'ok') problems.push('Catalog could produce no plan to check with Core.');
    else {
      const read = coreContracts.validateFormat({ schema, scope: 'project', target: { project: '/project', client: { id: 'claude-code', surface: 'cli' } }, mode: 'enterprise',
        plan, profiles: [profile], contents: [content], files: [] });
      encountered = [read.schema ?? read.encountered ?? schema];
      if (read.status !== 'ok') problems.push('Core refused a Catalog plan request (' + (read.problems?.[0]?.message ?? read.status) + ').');
    }
    rows.push(row('plan-request', { format: schema, producer: name('catalog'), consumer: name('core'), supported: [schema], encountered,
      capability: 'Review and Apply of Catalog selections', ...outcome(problems, encountered, [schema]) }));
  }
  {
    let toolData;
    try { toolData = JSON.parse(await readFile(join(root, 'public', 'workbench', 'tool-setup-data.json'), 'utf8')); } catch { /* Missing inputs are reported below. */ }
    const problems = [], encountered = [];
    if (!toolData) problems.push('No pinned Tool Setup inputs are configured.');
    else {
      encountered.push(toolData.recipe?.schema);
      const plugin = { name: toolData.recipe?.id, version: '1.0.0', description: 'Catalog tool combination', author: 'Workbench', license: 'Apache-2.0', keywords: [] };
      const read = reader.readRecipe(Buffer.from(JSON.stringify(plugin)), Buffer.from(JSON.stringify(toolData.recipe ?? null)));
      if (read.status !== 'ok') problems.push('Catalog refused the pinned recipe (' + read.status + ').');
      else if (toolData.source?.commit !== data?.commit) {
        problems.push('The recipe pins Catalog data ' + toolData.source?.commit + '; this host opened ' + (data?.commit ?? 'no revision') + '.');
      }
    }
    rows.push(row('recipe', { format: formats.recipe, producer: { package: 'Catalog data', version: toolData?.source?.commit ?? null }, consumer: name('catalog'),
      supported: [formats.recipe], encountered, capability: 'Tool Setup previews',
      ...(toolData ? outcome(problems, encountered.filter(Boolean), [formats.recipe]) : { status: 'missing', reason: problems[0] }) }));
    const qualifications = Object.entries(toolData?.qualifications ?? {}), bad = [];
    const seen = new Set();
    for (const [, record] of qualifications) {
      seen.add(record.schema);
      if (reader.readQualification(Buffer.from(JSON.stringify(record, null, 2) + '\n')).status !== 'ok') bad.push('Catalog refused a pinned tool qualification.');
    }
    rows.push(row('qualification', { format: formats.qualification, producer: { package: 'Catalog data', version: toolData?.source?.commit ?? null }, consumer: name('catalog'),
      supported: [formats.qualification], encountered: [...seen], capability: 'Tool Setup platform qualification',
      ...(qualifications.length ? outcome(bad, [...seen].filter(Boolean), [formats.qualification])
        : { status: 'missing', reason: 'No pinned tool qualifications are configured.' }) }));
  }
  {
    const directory = process.env.AIH_APPROVED_SCAN_SUMMARIES, format = scanContracts.formats.summary;
    const encountered = new Set(), problems = [];
    let count = 0;
    if (isAbsolute(directory ?? '')) {
      const keys = (await readdir(directory).catch(() => [])).filter(key => /^git-sha(1|256)-[a-f0-9]+$/.test(key)).slice(0, 2000);
      for (const key of keys) {
        const bytes = await readFile(join(directory, key, 'summary.json')).catch(() => null);
        if (!bytes || bytes.length > 2 * 1024 * 1024) continue;
        count++;
        let schema;
        try { const value = JSON.parse(bytes); schema = value.schema ?? value.format; } catch { /* Reported by the reader below. */ }
        if (schema) encountered.add(schema);
        const read = scan.readSummary(bytes);
        if (read.status !== 'ok') problems.push('Scan reads no ' + (schema ?? 'unnamed') + ' summary (' + read.status + ').');
      }
    }
    rows.push(row('scan-summary', { format, producer: { package: 'Scan evidence', version: null }, consumer: name('scan'), supported: [format],
      encountered: [...encountered], capability: 'Scan evidence and finding review', checked: count,
      ...(count ? outcome(problems, [...encountered], [format]) : { status: 'missing', reason: 'No saved Scan summaries are configured.' }) }));
  }
  {
    const id = 'urn:aihq:core:organization:0.1.0', fixtures = coreContracts.schemas?.[id]?.fixtures, problems = [];
    if (!fixtures) problems.push('Core publishes no organization policy format.');
    else if (coreContracts.validateOrganizationPolicy(fixtures.valid).status !== 'ok') problems.push('Core refused its own organization policy example.');
    else if (coreContracts.validateOrganizationPolicy(fixtures.invalid).status === 'ok') problems.push('Core accepted an invalid organization policy example.');
    rows.push({ ...row('organization-policy', { format: id, producer: { package: 'Organization repository', version: null }, consumer: name('core'), supported: [id],
      encountered: [id], capability: 'Organization policy', ...outcome(problems, [], [id]) }), roles: ['admin', 'enterprise'] });
  }
  return { rows };
}
