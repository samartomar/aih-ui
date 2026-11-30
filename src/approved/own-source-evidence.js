import { action, facts, hint, node, section } from './dom.js';

const scanned = new Set(['skill', 'agent', 'command', 'rule', 'hook', 'mcp']);
const text = (value, limit = 400) => typeof value === 'string' && value.length <= limit;

/** The Scan association and evidence check a queued source carries; anything else is dropped. */
export function checkedAssociation(value) {
  if (value == null) return null;
  const keys = ['scanKey', 'origin', 'folder', 'label', 'coverage', 'signature', 'scannedAt', 'run', 'summarySha256'];
  if (typeof value !== 'object' || !text(value.scanKey) || keys.some(key => value[key] != null && !text(value[key]))) throw Error('Invalid saved Scan association.');
  return { ...Object.fromEntries(keys.filter(key => value[key] != null).map(key => [key, value[key]])), exactFolder: value.exactFolder === true,
    authentication: 'Matched by content: every file the summary lists is in this source with the same SHA-256 and mode.',
    evidence: ['authenticated', 'unauthenticated', 'not-requested'].includes(value.evidence) ? value.evidence : 'not-requested' };
}

export const applicable = kind => scanned.has(kind);

/** Asks the host which retained or referenced Scan results cover exactly this source material. */
export async function checkAssociation({ files, reference, scanLocal, signal }) {
  const response = await fetch('/api/source-association', { method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ files: files.map(({ path, mode, sha256 }) => ({ path, mode, sha256 })), reference, ...(scanLocal ? { scanLocal } : {}) }) });
  const result = await response.json();
  if (!response.ok || result.status !== 'read') throw new Error(result.reason ?? 'The Scan association could not be checked.');
  return result;
}

export function chooseAssociation(result, reference) {
  const matched = result.associations ?? [];
  const pick = matched.find(row => row.scanKey === result.reference?.scanKey) ?? matched[0];
  if (!pick) return null;
  return { scanKey: pick.scanKey, origin: pick.origin, folder: pick.folder, label: pick.label, coverage: pick.coverage, signature: pick.signature,
    scannedAt: pick.scannedAt, run: pick.run, summarySha256: pick.summarySha256, exactFolder: pick.exactFolder === true,
    evidence: !reference?.trim() ? 'not-requested' : result.reference?.found && result.reference.matched ? 'authenticated' : 'unauthenticated' };
}

export function evidenceStatement(result, reference) {
  if (!reference?.trim()) return 'No evidence reference was entered.';
  const check = result.reference;
  if (!check?.found && check?.scanKey) return 'Unauthenticated · ' + check.reason;
  if (!check?.found) return 'Unauthenticated · ' + (check?.reason ?? 'the reference names no Scan key');
  return check.matched ? 'Authenticated · Scan key ' + check.scanKey + ' covers this source (' + check.signature + ')' : 'Unauthenticated · ' + (check.reason ?? 'the assessment does not cover this source');
}

/** The curation intent an admin's upstream, exact revision and audit declarations make. */
export function curationIntent(entry) {
  if (!entry.upstream || entry.identity.kind !== 'git') return null;
  return { format: 'aih-workbench-curation-intent/1', upstream: entry.upstream,
    source: { repository: entry.identity.repository, commit: entry.identity.commit, ...(entry.identity.subpath ? { path: entry.identity.subpath } : {}) },
    artifact: entry.artifactKind, administrator: entry.approver || null, audit: entry.audit || null,
    material: entry.fingerprint, scan: entry.association ? { key: entry.association.scanKey, signature: entry.association.signature } : null };
}

export function associationFacts(entry) {
  const association = entry.association;
  return [
    ['Scan association', !applicable(entry.artifactKind) ? 'Not applicable to this artifact type' : association
      ? association.scanKey + ' · ' + [association.label, association.coverage && association.coverage + ' coverage'].filter(Boolean).join(' · ') : 'No Scan result covers this source yet'],
    ['Scan origin', association ? association.origin === 'published' ? 'Published assessment' : 'Retained run ' + (association.run ?? '') : null],
    ['Scan authentication', association ? association.authentication + ' Signature: ' + (association.signature ?? 'none') + '.' : null],
    ['Evidence reference', association ? ({ authenticated: 'Authenticated by the matching Scan assessment', unauthenticated: 'Not authenticated', 'not-requested': 'None entered' }[association.evidence]) : null],
  ];
}

export function curationFacts(entry) {
  const intent = curationIntent(entry);
  return intent ? [['Curation intent', intent.upstream + ' at ' + intent.source.commit.slice(0, 12) + (intent.source.path ? ' · ' + intent.source.path : '') +
    ' · administrator ' + (intent.administrator ?? 'not named') + ' · audit ' + (intent.audit ?? 'not named')]] : [];
}

/** Hook restrictions and MCP approvals, compared between the imported policy and this draft. */
export function approvalsPanel(api) {
  const draft = api.draft.policyAuthoring ?? { rules: [], mcp: 'inherit' };
  const bare = id => String(id).split('/').at(-1);
  const items = new Map(api.data.items.map(item => [bare(item.itemId ?? item.id), item]));
  const kindOf = id => items.get(bare(id))?.kind ?? (/\.(hook|mcp)\./.exec(id)?.[1]);
  const base = (draft.base?.entries ?? []).filter(entry => entry.content?.item && ['hook', 'mcp'].includes(kindOf(entry.content.item)));
  const permittedBefore = new Set(base.filter(entry => entry.obligation === 'permitted').map(entry => entry.content.item));
  const prohibitedBefore = new Set(base.filter(entry => entry.obligation === 'prohibited').map(entry => entry.content.item));
  const rules = draft.rules.filter(rule => ['hook', 'mcp'].includes(rule.kind === 'kind' ? rule.subject : kindOf(rule.subject)));
  const selected = new Set([...api.draft.items.map(bare), ...rules.filter(rule => rule.obligation === 'permitted' && rule.kind === 'item').map(rule => bare(rule.subject))]
    .filter(id => ['hook', 'mcp'].includes(kindOf(id))));
  const prohibitedNow = new Set(rules.filter(rule => rule.obligation === 'prohibited' && rule.kind === 'item').map(rule => bare(rule.subject)));
  const kindProhibited = new Set(rules.filter(rule => rule.kind === 'kind' && rule.obligation === 'prohibited').map(rule => rule.subject));
  const rows = [];
  for (const id of new Set([...permittedBefore, ...prohibitedBefore, ...selected, ...prohibitedNow])) {
    const kind = kindOf(id);
    const now = prohibitedNow.has(id) || kindProhibited.has(kind) ? 'prohibited' : selected.has(id) ? 'permitted' : permittedBefore.has(id) ? 'not selected' : prohibitedBefore.has(id) ? 'prohibited' : 'not selected';
    const before = permittedBefore.has(id) ? 'permitted' : prohibitedBefore.has(id) ? 'prohibited' : 'not in the imported policy';
    const change = before === 'permitted' && now !== 'permitted' ? 'Revoked' : now === 'permitted' && before !== 'permitted' ? 'Granted' : now === before ? 'Unchanged' : 'Changed';
    rows.push([kind + ' · ' + id, change + ' · ' + before + ' → ' + now]);
  }
  const panel = section('Hook restrictions and MCP approvals',
    hint('Compared with the policy imported as this draft’s starting point. A hook runs only through a client route that supports hooks; Catalog and the policy review show which of your CLI targets do not. An approval covers the exact catalog item, not what a server does at run time.'),
    facts([['Imported baseline', draft.base?.id ?? 'None imported'], ['Project MCP configuration', { inherit: 'Keeps the existing policy', grant: 'Granted in chosen frameworks', decline: 'Declined' }[draft.mcp]],
      ['Hook kind rule', kindProhibited.has('hook') ? 'Prohibited' : 'No kind-wide hook rule'], ['MCP kind rule', kindProhibited.has('mcp') ? 'Prohibited' : 'No kind-wide MCP rule']]));
  if (rows.length) panel.append(facts(rows)); else panel.append(hint('No hook or MCP item differs between the imported policy and this draft.'));
  panel.append(hint('Not covered here: what is installed on any machine, and whether each CLI target can load a hook. Core’s policy review reports those.'));
  return panel;
}
