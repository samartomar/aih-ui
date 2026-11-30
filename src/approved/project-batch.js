import { action, checkbox, facts, field, hint, input, node, section } from './dom.js';

// The same exact choices for several project folders. Each folder has its own Core review, conflicts and result.
export function projectBatch(api, items, clients) {
  const panel = node('details', null, 'ix-evidence-fold');
  if (api.role === 'enterprise' ? !api.published?.source?.commitSha : api.role !== 'individual') return panel;
  const session = crypto.randomUUID();
  const targets = input(api.viewState.batchTargets ?? '', value => {
    api.viewState.batchTargets = value;
    reset();
  }, true);
  const client = node('select');
  for (const entry of clients) client.append(new Option(entry.name, entry.id));
  client.addEventListener('change', reset);
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  let active, working = false;

  async function post(step, body, detached = false) {
    const response = await fetch('/api/approved-batch-' + step, { method: 'POST',
      ...(detached ? { keepalive: true } : step !== 'prepare' && { signal: api.signal }),
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify(body) });
    return response.json();
  }
  function discard(detached) {
    const previous = active;
    active = undefined;
    if (previous) void post('cancel', { id: previous }, detached).catch(() => undefined);
  }
  function reset() {
    discard();
    output.replaceChildren();
    status.textContent = '';
  }
  api.setupInputEvents?.addEventListener('change', reset, { signal: api.signal });
  api.signal.addEventListener('abort', () => discard(true), { once: true });

  const review = action('Review every project', async () => {
    if (working) return;
    const chosen = api.itemsForClient(items, client.value);
    const folders = targets.value.split(/\r?\n/).map(row => row.trim()).filter(Boolean);
    reset();
    working = true;
    review.disabled = true;
    status.textContent = 'Asking Core to review each project…';
    try {
      const result = await post('prepare', { targets: folders, items: chosen.map(item => item.id), client: client.value,
        scope: api.draft.scope, source: api.role === 'enterprise' ? api.published.source : undefined,
        ...api.selectionInputs(chosen, client.value) });
      if (api.signal.aborted) return;
      active = result.id;
      render(result);
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { working = false; review.disabled = false; }
  }, true);

  function render(result) {
    status.textContent = result.reason ?? { ready: 'Review each project, then choose the ones to apply.',
      blocked: 'Resolve the conflicts before applying.' }[result.status] ?? result.status;
    if (result.conflicts?.length) {
      const list = node('ul');
      for (const conflict of result.conflicts) list.append(node('li', [conflict.code, conflict.targets.join(' and '), conflict.reason].join(' · ')));
      output.append(section('Scope conflicts', list));
    } else if (result.targets) output.append(hint('No scope conflict was found between these projects.'));
    const approved = new Map();
    for (const target of result.targets ?? []) {
      const card = section(target.label, facts([['Project folder', target.path], ['Review', target.status], ['Reason', target.reason],
        ['Affected scope', target.affected && target.affected.scope + ' · ' + target.affected.root],
        ['Core review digest', target.review?.reviewDigest]]));
      for (const step of target.review?.steps ?? []) card.append(hint(step.sentence ?? step.op));
      for (const row of target.diagnostics ?? []) card.append(hint(row.message ?? row.reason ?? row.code));
      if (target.id && api.draft.scope === 'project') card.append(checkbox('Apply to ' + target.label, false, on => {
        if (on) approved.set(target.path, { path: target.path, reviewDigest: target.review.reviewDigest, allowPartial: target.status === 'partial' });
        else approved.delete(target.path);
        apply.disabled = !approved.size;
      }));
      output.append(card);
    }
    const continuation = node('select');
    continuation.append(new Option('Stop after a failure', 'stop'), new Option('Continue with the other projects', 'independent'));
    const apply = action('Apply the approved projects', async () => {
      if (working || !active) return;
      const id = active;
      active = undefined;
      working = true;
      apply.disabled = true;
      try {
        const chosen = api.itemsForClient(items, client.value);
        const outcome = await post('apply', { id, confirmed: true, approved: [...approved.values()], continuation: continuation.value,
          ...api.selectionInputs(chosen, client.value) });
        if (api.signal.aborted) return;
        status.textContent = outcome.reason ?? outcome.applied + ' of ' + outcome.outcomes.length + ' projects applied.';
        for (const row of outcome.outcomes ?? []) output.append(section(row.label + ' · result', facts([['Core outcome', row.status],
          ['File check', row.fileState], ['Run receipt', row.runId], ['Reason', row.reason], ['Changed since review', row.changed]])));
      } catch (error) {
        if (!api.signal.aborted) status.textContent = error.message;
      } finally { working = false; }
    }, true);
    apply.disabled = true;
    if (api.draft.scope === 'project' && (result.targets ?? []).some(target => target.id)) output.append(field('After a failure', continuation), apply);
  }

  panel.append(node('summary', 'Apply to several projects'),
    hint('Enter one folder on each line, inside the configured project folder.'),
    field('Project folders', targets), field('Batch CLI target', client), review, status, output);
  return panel;
}
