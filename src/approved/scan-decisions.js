import { action, downloadJson, facts, field, fileField, hint, input, link, node, readStored, section, store } from './dom.js';

const format = 'aih-workbench-scan-decisions/1';
const noteKey = workspace => 'aih-workbench-scan-decisions:' + workspace.key;
const sha = /^[a-f0-9]{64}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;
const exactItem = /^[a-f0-9]{64}\/[^\x00-\x1f]{1,512}$/;
const text = (value, max = 1000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const valid = record => record && text(record.id, 100) && exactItem.test(record.item) && sha.test(record.summarySha256) &&
  /^git-sha1:[a-f0-9]{40}$/.test(record.scanKey) && Number.isSafeInteger(record.revision) && record.revision > 0 &&
  text(record.finding, 2048) && text(record.owner) && text(record.reviewer) && text(record.reason) && text(record.recordedAt, 32) &&
  (record.disposition === 'false-alarm' || (record.disposition === 'accepted-risk' && text(record.conditions) &&
    text(record.gaps) && date.test(record.reviewBy)));
const notes = key => {
  const value = readStored(key, []);
  return Array.isArray(value) ? value.filter(valid).slice(-200) : [];
};

export function exportFindingNotes(items, workspace) {
  const scope = new Set(items);
  return notes(noteKey(workspace)).filter(record => scope.has(record.item));
}

export function restoreFindingNotes(records, workspace) {
  const draftKey = noteKey(workspace);
  if (!Array.isArray(records) || records.length > 200 || !records.every(valid)) throw new Error('Finding review notes could not be read.');
  const merged = new Map(notes(draftKey).map(record => [record.id, record]));
  for (const record of records) {
    const existing = merged.get(record.id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(record)) throw new Error('A finding review note conflicts with a note already saved here.');
    merged.set(record.id, record);
  }
  if (!store(draftKey, [...merged.values()].slice(-200))) throw new Error('The browser could not store these finding notes.');
}

function dispositionLabel(value) {
  return value === 'false-alarm' ? 'False alarm' : 'Accepted risk';
}

function describe(record, evidence, findings, imported) {
  const state = record.summarySha256 !== evidence.sha256 ? 'Earlier evidence · reconsider'
    : !findings.has(record.finding) ? 'Finding unavailable in this assessment'
    : record.reviewBy && record.reviewBy < new Date().toISOString().slice(0, 10) ? 'Review date passed'
    : 'Scope matches this saved assessment';
  return facts([
    ['Decision', dispositionLabel(record.disposition)], ['Scope', state], ['Finding', record.finding],
    ['Organization (declared)', record.owner], ['Reviewer (declared)', record.reviewer], ['Reason', record.reason],
    ['Conditions', record.conditions], ['Accepted gaps', record.gaps], ['Review by', record.reviewBy],
    ['Evidence revision', record.revision], ['Evidence SHA-256', record.summarySha256],
    ['Record source', imported ? 'Imported note' : 'Local draft'], ['Recorded at', record.recordedAt],
  ]);
}

function findingIdentity(finding) {
  return [finding.tool, finding.ruleId, finding.code, finding.path, finding.line, finding.fingerprint, finding.fileSha256]
    .filter(value => value != null).join(' · ');
}

export function findingDecisions(item, evidence, api) {
  if (!['admin', 'enterprise'].includes(api.role) || !evidence.sha256) return null;
  const admin = api.role === 'admin';
  const key = noteKey(api.workspace);
  const assessment = evidence.assessment?.summary;
  const findings = evidence.assessment?.findings ?? [];
  const list = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  function show() {
    const records = notes(key).filter(record => record.item === item.id);
    const identities = new Set(findings.map(findingIdentity));
    list.replaceChildren(...records.map(record => describe(record, evidence, identities, !admin)));
    if (!records.length) list.append(hint('No review notes for this exact Catalog item.'));
  }
  const block = section('Finding review notes',
    hint('Reviewer and organization names are entered by the author. These notes do not change the active policy or Core admission.'));
  if (admin && findings.length) {
    const finding = node('select');
    finding.append(...findings.map((row, index) => new Option(findingIdentity(row), index)));
    const disposition = node('select');
    disposition.append(new Option('False alarm', 'false-alarm'), new Option('Accepted risk', 'accepted-risk'));
    const owner = input(api.draft.organization ?? '', () => {});
    const reviewer = input('', () => {});
    const reason = input('', () => {}, true);
    const conditions = input('', () => {}, true);
    const gaps = input('', () => {}, true);
    const reviewBy = node('input');
    reviewBy.type = 'date';
    const bounds = node('div', null, 'ix-stack');
    bounds.hidden = true;
    bounds.append(field('Conditions for acceptance', conditions), field('Gaps accepted', gaps), field('Review by date', reviewBy));
    disposition.addEventListener('change', () => { bounds.hidden = disposition.value !== 'accepted-risk'; });
    const save = action('Save finding review note', () => {
      const risk = disposition.value === 'accepted-risk';
      const record = {
        id: crypto.randomUUID(), item: item.id, summarySha256: evidence.sha256, scanKey: assessment.scanKey,
        revision: assessment.revision, finding: findingIdentity(findings[Number(finding.value)]),
        owner: owner.value.trim(), reviewer: reviewer.value.trim(), reason: reason.value.trim(),
        disposition: disposition.value, recordedAt: new Date().toISOString(),
        ...(risk ? { conditions: conditions.value.trim(), gaps: gaps.value.trim(), reviewBy: reviewBy.value } : {}),
      };
      if (!valid(record)) { status.textContent = 'Complete the reviewer, organization, reason and any risk acceptance bounds.'; return; }
      if (!store(key, [...notes(key), record].slice(-200))) { status.textContent = 'The browser could not save this review note.'; return; }
      show();
      status.textContent = 'Saved a local note for the exact finding and assessment.';
    });
    const form = node('details');
    form.append(node('summary', 'Record a finding disposition'), field('Finding', finding), field('Disposition', disposition),
      field('Organization', owner), field('Reviewer', reviewer), field('Reason', reason), bounds, save);
    block.append(form);
  } else if (!admin) {
    block.append(fileField('Open finding review notes', '.json,application/json', async file => {
      if (file.size > 1024 * 1024) throw new Error('Choose a review notes file up to 1 MB.');
      const value = JSON.parse(await file.text());
      if (value?.format !== format || !Array.isArray(value.records) || value.records.length > 200 || !value.records.every(valid)) {
        throw new Error('A finding review note in the file is unreadable.');
      }
      if (api.signal.aborted) return;
      const merged = new Map([...notes(key), ...value.records].map(record => [record.id, record]));
      if (!store(key, [...merged.values()].slice(-200))) throw new Error('The browser could not store these notes.');
      show();
      status.textContent = 'Opened review notes. Any note shown applies only to its recorded scope.';
    }, message => { if (!api.signal.aborted) status.textContent = message; }));
  }
  show();
  block.append(status, list);
  return block;
}

export function findingDecisionExports(api, items) {
  const records = exportFindingNotes(items, api.workspace);
  const available = new Map(api.data.items.map(item => [item.id, item]));
  const list = node('ul');
  for (const record of records) {
    const entry = node('li');
    entry.append(link((available.get(record.item)?.title ?? record.item) + ' · ' + dispositionLabel(record.disposition),
      api.route('scan') + '/' + encodeURIComponent(record.item)));
    list.append(entry);
  }
  return section('Finding review notes', hint('Local notes travel in a separate file.'), list,
    ...(records.length ? [action('Export finding review notes', () => downloadJson('workbench-finding-review.json', { format, records }))] : []),
    link('Open Scan evidence', api.route('scan')));
}
