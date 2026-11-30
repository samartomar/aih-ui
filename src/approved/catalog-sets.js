import { action, checkbox, facts, field, hint, node, readStored, section, store } from './dom.js';
import { installedVersionInputs, pinnedInputsUnavailable } from './version-inputs.js';
import { exportFindingNotes } from './scan-decisions.js';

async function request(path, body, signal) {
  const response = await fetch('/api/catalog-sets' + path, body === undefined ? { signal, cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const value = await response.json();
  if (!response.ok) throw new Error(value.reason ?? 'The prepared Catalog data could not be opened.');
  return value;
}

export async function openCatalogSet(commit) {
  await request('/select', { commit });
  location.reload();
}

const revisionsKey = api => 'aih-workbench-version-revisions:' + api.workspace.key;
const label = set => set.commit.slice(0, 12) + (set.default ? ' · host default' : '');
const installed = data => Object.fromEntries(['core', 'catalog', 'scan'].flatMap(name =>
  data.packages?.[name]?.version ? [[name, data.packages[name].version]] : []));

// Saved pins stay visible before a person edits a setup made from other inputs.
export function pinnedInputs(api) {
  const { versions, versionInputs } = api.draft;
  if (!Object.keys(versions ?? {}).length && !Object.keys(versionInputs ?? {}).length) return null;
  const now = installed(api.data);
  const missing = [...Object.entries(versions ?? {}).filter(([name, version]) => now[name] !== version).map(([name]) => name + ' package version'),
    ...pinnedInputsUnavailable(versionInputs, api.data)];
  const panel = section(missing.length ? 'Saved versions · unavailable here' : 'Saved versions', facts([
    ...Object.entries(versions ?? {}).map(([name, version]) => [name + ' version', version]),
    ...Object.entries(versionInputs?.packages ?? {}).map(([name, pin]) => [name + ' package SHA-256', pin.sha256]),
    ['Catalog data repository', versionInputs?.catalog?.repository], ['Catalog data commit', versionInputs?.catalog?.commit],
    ['Unavailable components', missing.length ? missing.join(', ') : 'None'],
    ['Choices unavailable here', String(api.draft.items.filter(id => !api.data.items.some(item => item.id === id)).length)]]));
  if (missing.length) {
    panel.append(hint('Review these pinned inputs before editing this setup.'));
    const commit = versionInputs?.catalog?.commit;
    if (commit && missing.includes('Catalog data commit')) {
      const choice = node('div');
      panel.append(choice);
      request('', undefined, api.signal).then(({ sets }) => {
        if (!sets.some(set => set.commit === commit)) choice.append(hint('This host has no prepared copy of that Catalog data.'));
        else choice.append(action('Open the pinned Catalog data', () => openCatalogSet(commit).catch(error => api.status(error.message))));
      }).catch(() => {});
    }
  }
  return panel;
}

export function catalogSets(api) {
  const output = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const panel = section('Catalog data on this host', output, status);
  request('', undefined, api.signal).then(({ sets, refused = [] }) => {
    const known = sets.filter(set => set.commit);
    const picker = node('select');
    for (const set of known) picker.append(new Option(label(set) + (set.active ? ' · open' : ''), set.commit));
    picker.value = known.find(set => set.active)?.commit ?? '';
    const review = node('div', null, 'ix-stack');
    const open = action('Open this Catalog data', async () => {
      open.disabled = true;
      status.textContent = 'Opening the prepared Catalog data…';
      try { await openCatalogSet(picker.value); } catch (error) { status.textContent = error.message; open.disabled = false; }
    });
    const compare = action('Review this version change', async () => {
      compare.disabled = true;
      review.replaceChildren(hint('Comparing the selected choices…'));
      try { showChange(api, review, status, await changeFor(api, picker.value)); }
      catch (error) { if (!api.signal.aborted) review.replaceChildren(hint(error.message)); } finally { compare.disabled = false; }
    });
    const update = () => { const set = known.find(row => row.commit === picker.value); open.disabled = compare.disabled = !set || set.active; review.replaceChildren(); };
    picker.addEventListener('change', update);
    update();
    output.replaceChildren(facts([['Open data revision', known.find(set => set.active)?.commit ?? 'No pinned data'], ['Prepared revisions', String(known.length)], ['Checked against', checkedText(known.find(set => set.active))]]),
      ...refused.map(row => hint((row.commit ? row.commit.slice(0, 12) + ' · ' : '') + row.reason)),
      field('Choose Catalog data', picker), open, compare, review, savedRevisions(api));
  }).catch(error => { if (!api.signal.aborted) output.replaceChildren(hint(error.message)); });
  return panel;
}

const checkedText = set => set?.checked ? set.checked.documents + ' documents of commit ' + set.checked.commit.slice(0, 12) +
  (set.checked.source === 'local-clone' ? ' in the local clone this host names' : ' in the Catalog repository') : 'Not checked · plans carry no data pin';

/** On an organization's host, the one set a member may open: the verified one the published policy names. */
export function policyCatalogSet(api) {
  const host = node('div');
  request('', undefined, api.signal).then(({ policy }) => {
    if (!policy || policy.active || policy.status === 'unavailable') return;
    const panel = section('Catalog data for the published policy');
    if (policy.status === 'not-held') panel.append(hint('The published policy names Catalog data this host does not hold and has not checked. Ask the host operator to add it.'));
    else {
      const open = action('Open the published policy’s Catalog data', async () => {
        open.disabled = true;
        try { await openCatalogSet(policy.commit); } catch (error) { api.status(error.message); open.disabled = false; }
      });
      panel.append(facts([['Catalog data revision', policy.commit]]), hint('This host has other Catalog data open. Nothing can be prepared until they agree.'), open);
    }
    host.append(panel);
  }).catch(() => {});
  return host;
}

/** Saves the draft and then opens the data, or does neither. Each step that fails puts back what was saved before it. */
export async function commitVersionChange({ save, restore, select }) {
  if (!save()) { restore(); throw new Error('The browser could not save this revision. The open Catalog data is unchanged.'); }
  try { await select(); } catch (error) { restore(); throw error; }
}

async function changeFor(api, commit) {
  const rules = api.draft.policyAuthoring?.rules ?? [];
  const items = [...new Set([...api.draft.items, ...rules.filter(rule => rule.kind === 'item').map(rule => rule.subject),
    ...Object.values(api.draft.baseItems ?? {}).flat()])];
  const inventory = await fetch('/api/approved-' + (api.role === 'individual' ? 'personal' : 'enterprise') + '-inventory?scope=project',
    { signal: api.signal, cache: 'no-store' }).then(response => response.json()).catch(() => ({}));
  return { commit, installed: inventory.status === 'ready' ? inventory.entries : [], ...await request('/compare', { commit, items }, api.signal) };
}

const evidenceText = row => row.evidence.same ? 'Same assessment' : row.evidence.before || row.evidence.after
  ? [row.evidence.before?.summarySha256?.slice(0, 12) ?? row.evidence.before?.status ?? 'None', row.evidence.after?.summarySha256?.slice(0, 12) ?? row.evidence.after?.status ?? 'None'].join(' → ') : 'No assessment';

function showChange(api, output, status, change) {
  const touched = change.items.filter(row => row.status !== 'unchanged');
  const evidence = change.items.filter(row => !row.evidence.same);
  const affected = new Set([...touched, ...evidence].map(row => row.from));
  const rules = api.draft.policyAuthoring?.rules ?? [];
  const names = new Map(api.data.items.map(item => [item.id, item.title]));
  const approvals = [
    ...(api.draft.reviewed ? ['Recorded review of this draft'] : []),
    ...rules.filter(rule => affected.has(rule.subject)).map(rule => 'Draft rule · ' + rule.obligation + ' · ' + (names.get(rule.subject) ?? rule.subject)),
    ...exportFindingNotes([...affected], api.workspace).map(note => 'Finding review note · ' + note.reviewer + ' · ' + (names.get(note.item) ?? note.item)),
    ...(api.published?.source ? api.published.selection.items.filter(id => affected.has(id)).map(id => 'Published permission · ' + (names.get(id) ?? id)) : []),
    ...change.installed.filter(entry => [...touched, ...evidence].some(row => row.itemId && entry.items?.includes(row.itemId)))
      .map(entry => 'Approved installation · ' + entry.managementId + (entry.lastRun?.runId ? ' · run ' + entry.lastRun.runId : '')),
  ];
  const list = (title, rows) => {
    const details = node('details');
    details.open = rows.length > 0;
    const entries = node('ul');
    for (const row of rows) entries.append(node('li', row));
    details.append(node('summary', title + ' (' + rows.length + ')'), entries);
    return details;
  };
  const accepted = new Set();
  const choices = touched.filter(row => row.to).map(row => checkbox('Use the changed version of ' + (row.title ?? row.itemId), false,
    value => { if (value) accepted.add(row.from); else accepted.delete(row.from); }));
  output.replaceChildren(facts([['From data revision', change.from?.commit], ['To data revision', change.to.commit],
    ['Added frameworks', change.frameworks.added.join(', ') || 'None'], ['Removed frameworks', change.frameworks.removed.join(', ') || 'None'],
    ['Unaffected choices', String(change.items.length - affected.size)]]),
  list('Affected items', touched.map(row => [row.title ?? row.itemId ?? row.from, row.status].join(' · '))),
  list('Affected evidence', evidence.map(row => [row.title ?? row.itemId, evidenceText(row)].join(' · '))),
  list('Affected approvals', approvals), ...choices,
  action('Save this revision of the draft', async event => {
    event.currentTarget.disabled = true;
    try { await applyChange(api, change, accepted, { items: touched.map(row => row.from), evidence: evidence.map(row => row.from), approvals }); }
    catch (error) { status.textContent = error.message; }
  }, true));
}

async function applyChange(api, change, accepted, affected) {
  const rows = new Map(change.items.map(row => [row.from, row]));
  const moved = id => { const row = rows.get(id); return row?.to && (row.status === 'unchanged' || accepted.has(id)) ? row.to : id; };
  const frameworks = new Map(change.frameworkIds);
  const { draft } = api;
  const before = { items: draft.items, versions: draft.versions, versionInputs: draft.versionInputs, rules: draft.policyAuthoring?.rules ?? [] };
  const response = await fetch('/api/packages', { cache: 'no-store' });
  const { packages } = await response.json();
  const data = { packages: Object.fromEntries(packages.map(row => [row.name, row])), catalogPin: change.to };
  const next = { ...draft, items: [...new Set(draft.items.map(moved))], reviewed: '', versions: installed(data), versionInputs: installedVersionInputs(data),
    baseItems: Object.fromEntries(Object.entries(draft.baseItems ?? {}).map(([client, ids]) => [client, ids.map(moved)])),
    bases: Object.fromEntries(Object.entries(draft.bases ?? {}).map(([client, id]) => [client, frameworks.get(id) ?? id])),
    ...(draft.policyAuthoring && { policyAuthoring: { ...draft.policyAuthoring, rules: draft.policyAuthoring.rules.map(rule => ({ ...rule,
      subject: rule.kind === 'item' ? moved(rule.subject) : rule.kind === 'framework' ? frameworks.get(rule.subject) ?? rule.subject : rule.subject })) } }) };
  const saved = readStored(revisionsKey(api), []);
  const revision = { id: crypto.randomUUID(), savedAt: new Date().toISOString(), from: change.from, to: change.to, affected, before,
    after: { items: next.items, versions: next.versions, versionInputs: next.versionInputs, rules: next.policyAuthoring?.rules ?? [] } };
  await commitVersionChange({
    save: () => store(revisionsKey(api), [...(Array.isArray(saved) ? saved : []), revision].slice(-10)) && api.storeDraft(next),
    restore: () => { store(revisionsKey(api), saved); api.storeDraft(draft); },
    select: () => request('/select', { commit: change.commit }),
  });
  location.reload();
}

function savedRevisions(api) {
  const saved = readStored(revisionsKey(api), []);
  if (!Array.isArray(saved) || !saved.length) return node('div');
  const details = node('details');
  details.append(node('summary', 'Saved draft revisions (' + saved.length + ')'));
  for (const row of saved) details.append(facts([['Revision', row.id], ['Saved at', row.savedAt], ['From data revision', row.from?.commit], ['To data revision', row.to?.commit],
    ['Affected items', String(row.affected.items.length)], ['Affected evidence', String(row.affected.evidence.length)], ['Affected approvals', row.affected.approvals.join(', ') || 'None']]));
  return details;
}
