import { action, checkbox, facts, field, hint, input, node, section } from './dom.js';

const endpoint = '/api/approved-installed';
const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const short = value => typeof value === 'string' && value.length > 24 ? value.slice(0, 20) + '…' : value;
const ownershipText = ownership => ownership?.status === 'managed' ? `managed by ${ownership.owner} (${ownership.state})`
  : ownership?.status === 'user-owned' ? 'exists and is not managed by Core' : ownership?.status === 'absent' ? 'does not exist yet' : 'ownership unavailable';

// Authored changes: a folder in the project that declares Core change documents. Reading it shows exactly what each change
// would do and which of its targets Core already owns; every review is bound to the digest of what was read.
export function authoredChanges(api, { review: canReview = true } = {}) {
  const session = crypto.randomUUID();
  const personal = api.role === 'individual';
  const statusEndpoint = personal ? '/api/approved-personal' : '/api/approved-enterprise';
  const path = input('', () => { clear(); });
  path.placeholder = 'changes/my-setup';
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const selection = node('div', null, 'ix-stack');
  const reviewOutput = node('div', null, 'ix-stack');
  const buttons = node('div', null, 'ix-buttons');
  let project, read, active, working = false, omitUnchecked = false, lastOnly;
  const included = new Set();

  async function post(body, detached = false) {
    const response = await fetch(endpoint, { method: 'POST', ...(detached ? { keepalive: true } : { signal: api.signal }),
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify({ area: 'changes', binding: project, ...body }) });
    return response.json();
  }
  function clear() {
    read = undefined;
    output.replaceChildren();
    selection.replaceChildren();
    reviewOutput.replaceChildren();
    status.textContent = '';
    update();
  }
  function update() {
    const ready = Boolean(project && read?.status === 'read' && read.changes && !working);
    for (const button of buttons.querySelectorAll('button')) button.disabled = !ready || !included.size;
    readButton.disabled = !project || working;
  }
  async function drop(detached = false) {
    const previous = active;
    active = undefined;
    if (previous) await post({ action: 'cancel', id: previous.id, reviewDigest: previous.review.reviewDigest }, detached).catch(() => undefined);
  }

  function showRead(result) {
    output.replaceChildren();
    included.clear();
    selection.replaceChildren();
    if (result.status !== 'read' || !result.changes) {
      output.append(hint(result.reason ?? result.status));
      if (result.files) output.append(facts([['Source digest', result.digest], ['Files read', String(result.files.length)]]));
      return;
    }
    output.append(facts([['Source folder', result.path], ['Source digest', result.digest], ['Files read', String(result.files.length)],
      ['Declaration', result.declaration?.format + ' · ' + short(result.declaration?.sha256)],
      ['Core ownership of targets', result.ownership?.status]]));
    for (const problem of result.problems ?? []) output.append(hint(problem));
    const owners = new Map((result.ownership?.targets ?? []).map(target => [target.managementId + '/' + target.operation, target.ownership]));
    for (const change of result.changes) {
      included.add(change.managementId);
      const details = node('details');
      details.open = true;
      details.append(node('summary', change.managementId + (change.identity ? ' · ' + short(change.identity) : '')));
      if (change.problem) { details.append(hint(change.problem)); output.append(details); continue; }
      details.append(facts([['Change identity', change.identity], ['Change file', change.file], ['Scopes', change.targets?.join(', ')],
        ['Requires', change.requires?.join(', ') || null]]));
      if (change.refused) details.append(hint(change.refused));
      if (change.declaredInputs?.length) details.append(node('h4', 'Declared inputs'), list(change.declaredInputs.map(entry =>
        `${entry.name} (${entry.type}${entry.required ? ', required' : ''}${entry.sensitive ? ', sensitive' : ''}) = ${entry.value === null ? 'unset' : JSON.stringify(entry.value)}`)));
      if (change.materials?.length) details.append(node('h4', 'Material identity'), list(change.materials.map(material =>
        `${material.id} · ${material.path} · sha256 ${short(material.sha256)} · ${material.byteLength} bytes · ${material.state}`)));
      details.append(node('h4', 'Operations and targets'), list(change.operations.map(operation =>
        `${operation.kind} · ${operation.target ?? 'no file target'} · ${operation.scope} · ${ownershipText(owners.get(change.managementId + '/' + operation.id))}`)));
      output.append(details);
      selection.append(checkbox('Include ' + change.managementId, true, checked => {
        if (checked) included.add(change.managementId); else included.delete(change.managementId);
        update();
      }));
    }
    if (result.groups?.length) output.append(node('h4', 'Named groups'), list(result.groups.map(group => `${group.id}: ${group.members.join(', ')}`)));
  }

  async function readSource() {
    working = true;
    update();
    reviewOutput.replaceChildren();
    await drop();
    try {
      const result = await post({ action: 'read', path: path.value.trim() });
      if (api.signal.aborted) return;
      read = result;
      showRead(result);
      status.textContent = result.status === 'read' ? 'Source read. Nothing was changed.' : '';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { working = false; update(); }
  }

  async function prepare(operation, resolutions, only) {
    if (!read || working) return;
    lastOnly = only;
    working = true;
    update();
    reviewOutput.replaceChildren();
    status.textContent = '';
    await drop();
    try {
      const result = await post({ action: 'prepare', path: read.path, expectedDigest: read.digest, operation, include: only ?? [...included], ...(operation === 'update' && !only && omitUnchecked && { omit: read.changes.map(row => row.managementId).filter(id => !included.has(id)) }), ...(resolutions && { resolutions }) });
      if (api.signal.aborted) return;
      showReview(result, operation);
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { working = false; update(); }
  }

  function showReview(result, operation) {
    reviewOutput.replaceChildren();
    if (result.status === 'changed') {
      status.textContent = result.reason;
      reviewOutput.append(facts([['Digest you read', short(result.previousDigest)], ['Digest now', short(result.digest)]]), action('Read the source again', readSource));
      return;
    }
    if (result.review) {
      reviewOutput.append(facts([['Operation', operation], ['Source folder', result.path], ['Source digest', result.digest], ['Core review digest', result.review.reviewDigest],
        ['Project folder', result.project]]));
      if (result.review.steps?.length) reviewOutput.append(node('h4', 'Core reviewed changes'), list(result.review.steps.map(step =>
        `${step.managementId ?? ''} · ${step.sentence ?? step.op} · ${step.effect ?? ''}`)));
      if (result.review.groups?.length) reviewOutput.append(node('h4', 'Named groups in this review'), list(result.review.groups.map(group => `${group.id}: ${group.members.join(', ')}`)));
    }
    if (result.entries?.length) reviewOutput.append(node('h4', 'Per-change outcome'), list(result.entries.flatMap(entry => [
      `${entry.managementId} · ${entry.disposition}${entry.status ? ' · ' + entry.status : ''}${entry.reason ? ' · ' + entry.reason : ''}`,
      ...(entry.members ?? []).map(member => `  ${member.action ?? ''} · ${member.path}${member.reason ? ' · ' + member.reason : ''}`)])));
    if (!result.id && result.review?.conflicts?.length) conflicts(result.review.conflicts, operation);
    for (const diagnostic of result.diagnostics ?? []) reviewOutput.append(hint([diagnostic.path, diagnostic.message ?? diagnostic.reason ?? diagnostic.code].filter(Boolean).join(' · ')));
    if (!result.id || !['ready', 'partial'].includes(result.status) || !result.review?.reviewDigest) { status.textContent = result.reason ?? result.code ?? result.status; return; }
    active = result;
    approval(result);
    status.textContent = result.status === 'partial' ? 'Core prepared a partial change. Review the skipped effects before deciding.' : 'Core prepared the change for your review.';
  }

  function conflicts(rows, operation) {
    const picks = rows.map(conflict => {
      const select = node('select');
      select.append(new Option('Choose a resolution', ''));
      for (const choice of conflict.choices ?? []) select.append(new Option({ replace: 'Replace and retain the original', adopt: 'Adopt these matching bytes', skip: 'Skip this effect' }[choice] ?? choice, choice));
      reviewOutput.append(section([conflict.target, conflict.key, conflict.reason].filter(Boolean).join(' · '), field('Conflict resolution', select),
        hint('Current value: ' + (typeof conflict.existing === 'string' ? conflict.existing.slice(0, 200) : JSON.stringify(conflict.existing ?? null).slice(0, 200)))));
      return { conflict, select };
    });
    reviewOutput.append(action('Prepare with these resolutions', () => {
      const resolutions = picks.filter(pick => pick.select.value).map(({ conflict, select }) => ({ managementId: conflict.managementId, step: conflict.step, choice: select.value, observedSha256: conflict.observedSha256 }));
      if (!resolutions.length) { status.textContent = 'Choose a resolution for a conflict.'; return; }
      void prepare(operation, resolutions, lastOnly);
    }));
  }

  function approval(result) {
    const apply = action('Apply reviewed authored changes', async () => {
      if (active !== result || working) return;
      active = undefined;
      working = true;
      update();
      for (const control of controls.querySelectorAll('input, button')) control.disabled = true;
      try {
        const outcome = await post({ action: 'apply', id: result.id, reviewDigest: result.review.reviewDigest, confirmed: true, ...(result.status === 'partial' && { allowPartial: true }) });
        if (api.signal.aborted) return;
        status.textContent = outcome.status === 'applied' ? 'Core completed the reviewed operation.' : (outcome.reason ?? outcome.code ?? outcome.status);
        reviewOutput.append(facts([['Core outcome', outcome.status], ['Run receipt', outcome.runId], ['File check', outcome.fileState], ['Changed since review', outcome.changed]]));
        if (outcome.members?.length) reviewOutput.append(list(outcome.members.map(member => [member.kind, member.path, member.intent + ' → ' + member.outcome, member.check].filter(Boolean).join(' · '))));
        document.dispatchEvent(new CustomEvent('aih-installed-changed'));
      } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
      finally { working = false; update(); }
    }, true);
    apply.disabled = true;
    const cancel = action('Cancel authored review', async () => {
      if (active !== result || working) return;
      await drop();
      reviewOutput.replaceChildren();
      status.textContent = 'Review cancelled. No changes were applied.';
    });
    const consent = checkbox(result.status === 'partial' ? 'I reviewed and approve these authored changes, leaving out the skipped effects' : 'I reviewed and approve these authored changes', false, value => { apply.disabled = !value; });
    const controls = section(null, consent, apply, cancel);
    reviewOutput.append(controls);
  }

  const readButton = action('Read change source', readSource);
  if (canReview) buttons.append(action('Review install', () => prepare('install')), action('Review update from source', () => { omitUnchecked = false; return prepare('update'); }),
    action('Review update leaving out unchecked changes', () => { omitUnchecked = true; return prepare('update'); }),
    action('Review removal of selected changes', () => prepare('remove')));
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Authored changes from your folder'),
    hint('A folder inside the project with an aih-changes.json that names Core change documents. Reading it changes nothing.'),
    field('Source folder in the project', path), readButton, status, output, selection, buttons, reviewOutput);
  fetch(statusEndpoint, { signal: api.signal }).then(response => response.json()).then(result => {
    if (api.signal.aborted) return;
    if (result.status === 'configured') project = result.project;
    else status.textContent = result.reason ?? 'The project folder is unavailable.';
    update();
  }).catch(() => {});
  api.signal.addEventListener('abort', () => { void drop(true); }, { once: true });
  document.addEventListener('aih-installed-accept', async event => {
    if (!canReview || !event.detail?.path) return;
    path.value = event.detail.path;
    panel.open = true;
    await readSource();
    if (read?.status === 'read' && read.changes) { omitUnchecked = false; await prepare('update', undefined, [event.detail.managementId]); }
  }, { signal: api.signal });
  update();
  return panel;
}
