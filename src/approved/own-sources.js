import { action, checkbox, downloadJson, facts, field, hint, input, node, section } from './dom.js';
import { setupMessage, setupRequest } from './setup-host.js';
import { applicable, approvalsPanel, associationFacts, checkAssociation, checkedAssociation, chooseAssociation, curationFacts, curationIntent, evidenceStatement } from './own-source-evidence.js';

const sourceKinds = new Map([
  ['local', 'Local folder'], ['git', 'Git'], ['npm', 'npm'], ['pypi', 'PyPI'],
  ['oci', 'OCI'], ['https', 'HTTPS endpoint'],
]);
const artifacts = new Map([
  ['', 'Choose an artifact type'], ['skill', 'Skill'], ['agent', 'Agent'], ['mcp', 'MCP server'],
  ['command', 'Command'], ['rule', 'Rule'], ['hook', 'Hook'], ['other', 'Other'],
]);
const metadata = ['targets', 'platform', 'effects', 'permissions', 'dataClasses', 'approver', 'evidence', 'upstream', 'audit'];
const text = (value, limit = 600) => typeof value === 'string' && value.length <= limit;
const sha256 = /^[a-f0-9]{64}$/;
const identityFields = {
  local: ['path'],
  git: ['repository', 'commit', 'subpath'],
  npm: ['package', 'version'],
  pypi: ['location', 'digest'],
  oci: ['location', 'digest', 'platform'],
  https: ['location', 'digest'],
};

function checkedIdentity(value) {
  const kind = value?.kind;
  if (!sourceKinds.has(kind)) throw Error('Invalid source identity.');
  const result = { kind };
  for (const key of identityFields[kind]) {
    if (value[key] == null && ['subpath'].includes(key)) continue;
    if (!text(value[key], 2048) || !value[key]) throw Error('Invalid source identity.');
    result[key] = value[key];
  }
  if (kind === 'local' && (result.path.startsWith('/') || /[\\:\0]/.test(result.path) || result.path.split('/').includes('..'))) {
    throw Error('Use a source path within the configured project.');
  }
  if (kind === 'git' || kind === 'https') {
    try {
      const url = new URL(kind === 'git' ? result.repository : result.location);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        (kind === 'git' && !/^[a-f0-9]{40}$/.test(result.commit))) throw Error();
    } catch {
      throw Error('Use an exact HTTPS source without credentials or query values.');
    }
  }
  if (['pypi', 'oci', 'https'].includes(kind) && !sha256.test(result.digest)) throw Error('Use an exact SHA-256 source identity.');
  return result;
}

export function checkedOwnSources(entries = []) {
  if (!Array.isArray(entries) || entries.length > 32) throw Error('Invalid saved sources.');
  return entries.map(entry => {
    if (!entry || !text(entry.id, 64) || !artifacts.get(entry.artifactKind) || !['read', 'declared'].includes(entry.status) ||
        (entry.status === 'read' && !sha256.test(entry.fingerprint ?? '')) ||
        (entry.integrity != null && !/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.integrity))) throw Error('Invalid saved source.');
    const details = Object.fromEntries(metadata.map(key => {
      const value = entry[key] ?? '';
      if (!text(value)) throw Error('Invalid saved source details.');
      return [key, value];
    }));
    const association = checkedAssociation(entry.association);
    return { id: entry.id, identity: checkedIdentity(entry.identity), artifactKind: entry.artifactKind, status: entry.status,
      fingerprint: entry.fingerprint ?? null, integrity: entry.integrity ?? null, ...details, ...(association ? { association } : {}) };
  });
}

function drop(title, value) {
  const details = node('details');
  details.append(node('summary', title), node('pre', JSON.stringify(value, null, 2)));
  return details;
}

export function ownSourceSummary(entries) {
  return entries.map(entry => section(artifacts.get(entry.artifactKind) + ' · ' + sourceKinds.get(entry.identity.kind),
    facts([
      ['Source', Object.values(entry.identity).slice(1).join(' · ')],
      ['Material SHA-256', entry.fingerprint],
      ['npm integrity', entry.integrity],
      ['Declared consumers', entry.targets || null],
      ['Platform', entry.platform || null],
      ['Expected effects', entry.effects || null],
      ['Permissions', entry.permissions || null],
      ['Data classes', entry.dataClasses || null],
      ['Declared approver', entry.approver || null],
      ['Evidence or receipt', entry.evidence || null],
      ['Upstream framework and item', entry.upstream || null],
      ['Audit reference', entry.audit || null],
      ...associationFacts(entry), ...curationFacts(entry),
      ['Review status', entry.status === 'read' ? 'Material read. Project operation needs a separate review.' : 'Declared. No material was acquired.'],
    ])));
}

export function ownSources(api) {
  const admin = api.role === 'admin';
  const fields = new Map();
  const newText = (name, limit = 600) => {
    const control = input('', () => { proposed.replaceChildren(); });
    control.maxLength = limit;
    fields.set(name, control);
    return control;
  };
  const classify = newText('input', 2048);
  const kind = node('select');
  for (const [id, label] of artifacts) kind.add(new Option(label, id));
  const method = node('select');
  method.add(new Option('Classify a source link, folder or npm specification', 'classify'));
  if (admin) {
    for (const id of ['pypi', 'oci', 'https']) method.add(new Option(sourceKinds.get(id) + ' declaration', id));
  }
  const declaration = node('div', null, 'ix-stack');
  const location = newText('location', 2048);
  const digest = newText('digest', 100);
  const targetPlatform = newText('platform');
  const expected = newText('integrity', 300);
  expected.placeholder = 'sha512-…';
  const network = checkbox('Allow this Git or npm acquisition', false, () => {});
  const discovery = node('div', null, 'ix-stack');
  discovery.setAttribute('role', 'status');
  const proposed = node('div', null, 'ix-stack');
  const list = node('div', null, 'ix-stack');
  let reviewed, revision = 0;
  const panel = node('details', null, 'ix-evidence-fold');
  const status = hint('');
  status.setAttribute('role', 'status');
  const baseLabels = [['targets', 'Consumers'], ['platform', 'Platform'], ['effects', 'Expected effects']];
  const adminLabels = [['permissions', 'Permissions'], ['dataClasses', 'Data classes'], ['approver', 'Approver'],
    ['evidence', 'Evidence or Catalog receipt'], ['upstream', 'Upstream framework and item'], ['audit', 'Audit reference']];
  const resets = () => {
    revision++;
    reviewed = undefined;
    discovery.replaceChildren();
    proposed.replaceChildren();
    status.textContent = '';
  };
  function renderQueue() {
    const queued = checkedOwnSources(api.draft.ownSources);
    list.replaceChildren(...ownSourceSummary(queued).map((panel, at) => {
      panel.append(action('Remove source', () => {
        api.change('ownSources', queued.filter(entry => entry.id !== queued[at].id));
        renderQueue();
        kind.focus();
      }));
      return panel;
    }));
    const curation = queued.map(curationIntent).filter(Boolean);
    if (queued.length) list.append(action('Export source intake', () => downloadJson('workbench-source-intake.json',
      { format: 'aih-workbench-source-intake/1', sources: queued, ...(curation.length ? { curation } : {}) })));
  }

  function showCandidate(result) {
    const { candidate, identity, fingerprint, discovery: found } = result;
    discovery.replaceChildren(facts([
      ['Catalog result', result.status],
      ['Candidate', candidate ? Object.values(candidate).join(' · ') : undefined],
      ['Source identity', identity ? Object.values(identity).join(' · ') : undefined],
      ['Material SHA-256', fingerprint],
      ['Registry', result.registry],
      ['npm integrity', result.integrity],
      ['Reason', result.reason],
    ]));
    if (result.status !== 'read') return;
    discovery.append(drop('File paths, modes and hashes', result.files), drop('Skipped entries', result.skipped),
      drop('Catalog-discovered items, notices and unrecognized entries', found));
    if (result.ownership) discovery.append(drop('Core project ownership', result.ownership));
  }

  async function acquire(actionName) {
    const began = ++revision;
    reviewed = undefined;
    proposed.replaceChildren();
    status.textContent = '';
    discovery.replaceChildren(hint('Reading the source through Catalog…'));
    try {
      const result = await setupRequest(actionName, {
        input: classify.value, integrity: expected.value || undefined, acquire: network.querySelector('input').checked,
      }, api.signal);
      if (began !== revision || api.signal?.aborted) return;
      if (result.status === 'read') reviewed = result;
      showCandidate(result);
    } catch {
      if (began === revision && !api.signal?.aborted) discovery.replaceChildren(hint('Catalog could not read this source.'));
    }
  }

  function preview() {
    status.textContent = '';
    proposed.replaceChildren();
    let source = reviewed;
    if (method.value !== 'classify') {
      const value = location.value.trim();
      const pin = digest.value.trim().replace(/^sha256:/, '');
      if (!value || !sha256.test(pin) || (method.value === 'oci' && !targetPlatform.value.trim())) {
        status.textContent = 'Enter the exact source, a SHA-256 digest and the platform for OCI.';
        return;
      }
      if (method.value === 'https') {
        try {
          const url = new URL(value);
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw Error();
        } catch {
          status.textContent = 'Use an HTTPS endpoint without credentials, query values or fragments.';
          return;
        }
      }
      source = { status: 'declared', identity: { kind: method.value, location: value, digest: pin,
        ...(method.value === 'oci' ? { platform: targetPlatform.value.trim() } : {}) } };
    }
    if (!source || !kind.value) {
      status.textContent = 'Choose an artifact type and read its exact source first.';
      return;
    }
    const details = Object.fromEntries(metadata.map(key => [key, fields.get(key)?.value.trim() ?? '']));
    let record;
    try {
      [record] = checkedOwnSources([{ id: crypto.randomUUID(), identity: source.identity,
        fingerprint: source.fingerprint, integrity: source.integrity, status: source.status, artifactKind: kind.value, ...details }]);
    } catch (error) {
      status.textContent = error.message;
      return;
    }
    const saved = checkedOwnSources(api.draft.ownSources);
    const exactSource = saved.filter(entry => JSON.stringify(entry.identity) === JSON.stringify(record.identity));
    const locationOf = ({ kind, path, repository, subpath, package: name, location }) =>
      JSON.stringify([kind, path, repository, subpath, name, location]);
    if (exactSource.some(entry => entry.fingerprint === record.fingerprint && entry.artifactKind === record.artifactKind)) {
      status.textContent = 'This exact source and artifact type are already in the draft.';
      return;
    }
    if (saved.some(entry => locationOf(entry.identity) === locationOf(record.identity) &&
        (entry.fingerprint !== record.fingerprint || !exactSource.includes(entry)))) {
      proposed.append(hint('The material changed at this source. The draft retains the previous identity separately.'));
    }
    let current = record;
    const summaryHost = node('div', null, 'ix-stack');
    const draw = () => summaryHost.replaceChildren(...ownSourceSummary([current]));
    draw();
    const associate = scanLocal => async () => {
      if (!applicable(current.artifactKind)) { status.textContent = 'Scan does not assess this artifact type.'; return; }
      if (!source.files?.length) { status.textContent = 'Read the source material first; a declaration has no files to match.'; return; }
      status.textContent = scanLocal ? 'Scanning the source, then matching it…' : 'Matching retained Scan results with this source…';
      try {
        const result = await checkAssociation({ files: source.files, reference: current.evidence, scanLocal, signal: api.signal });
        if (api.signal?.aborted) return;
        const association = chooseAssociation(result, current.evidence);
        [current] = checkedOwnSources([{ ...current, ...(association ? { association } : {}) }]);
        if (!association) delete current.association;
        draw();
        status.textContent = (association ? 'Scan result matched this source.' : 'No Scan result covers this exact source yet.') + ' ' + evidenceStatement(result, current.evidence);
      } catch (error) { if (!api.signal?.aborted) status.textContent = error.message; }
    };
    const tools = [action('Check Scan association', associate())];
    if (record.identity.kind === 'local') tools.push(action('Scan this source, then associate', associate(record.identity.path)));
    proposed.append(summaryHost, ...(admin && applicable(record.artifactKind) && source.files ? tools : []), action('Add reviewed source to draft', () => {
      if (saved.length >= 32) { status.textContent = 'This draft can hold up to 32 sources.'; return; }
      api.change('ownSources', [...saved, current]);
      proposed.replaceChildren();
      status.textContent = 'Source saved to the draft.';
      renderQueue();
    }, true));
  }

  const classifications = section(null, field('Source link or folder', classify),
    field('Expected npm integrity', expected), network,
    action('Classify source', () => acquire('classify-source')),
    action('Read source material', () => acquire('acquire-source')), discovery);
  function setMethod() {
    resets();
    classifications.hidden = method.value !== 'classify';
    declaration.hidden = method.value === 'classify';
  }
  method.addEventListener('change', setMethod);
  classify.addEventListener('input', resets);
  expected.addEventListener('input', resets);
  kind.addEventListener('change', () => { proposed.replaceChildren(); });
  declaration.append(field('Exact source location', location), field('SHA-256 digest', digest),
    hint('This host can record these identities. Published Catalog acquisition is available for local folders, Git and npm.'));
  panel.append(node('summary', 'Inspect and record your sources'), field('Artifact type', kind), field('Source type', method),
    classifications, declaration, ...[...baseLabels, ...(admin ? adminLabels : [])].map(([id, label]) =>
      field(label, id === 'platform' ? targetPlatform : newText(id))),
    ...(admin ? [hint('Hooks require a compatible client route. MCP approvals and revocations are controlled by the organization policy.'), approvalsPanel(api)] : []),
    action('Preview source intake', preview), status, proposed, list);
  setMethod();
  renderQueue();
  return panel;
}
