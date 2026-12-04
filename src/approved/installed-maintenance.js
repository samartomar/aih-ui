import { action, facts, hint, link, node, section } from './dom.js';
import { installedRecovery, installStateLabel, interruptedExplanation } from './installed-recovery.js';

const endpoint = '/api/approved-installed';
const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const short = value => typeof value === 'string' && value.length > 22 ? value.slice(0, 18) + '…' : value;
const updateText = update => ({
  current: 'Up to date with its source',
  available: 'Update available',
  stale: 'Stale source',
  unknown: 'Update source unknown',
}[update.state] ?? update.state);
const memberText = counts => Object.entries(counts).filter(([, count]) => count).map(([name, count]) => `${count} ${name}`).join(', ') || 'no recorded members';
const provenanceText = provenance => provenance ? [provenance.kind, provenance.repository, provenance.path, provenance.sourceDigest && 'digest ' + short(provenance.sourceDigest)].filter(Boolean).join(' · ') : null;

// Keeps what a person decided about an update or suggestion, with the version and source it answered. The page only
// names the finding; the host recomputes the versions and provenance from Core and the source before writing a record.
export function maintenancePanel(api) {
  const session = crypto.randomUUID();
  const statusEndpoint = api.role === 'individual' ? '/api/approved-personal' : '/api/approved-enterprise';
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const kept = node('div', null, 'ix-stack');
  let project, busy = false;
  const recovery = installedRecovery(api, { project: () => project, changed: () => { void refresh(); } });

  async function post(body) {
    const response = await fetch(endpoint, { method: 'POST', signal: api.signal,
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify({ area: 'maintenance', binding: project, ...body }) });
    return response.json();
  }

  async function refresh() {
    if (busy || !project) return;
    busy = true;
    try {
      const result = await post({ action: 'overview' });
      if (api.signal.aborted) return;
      render(result);
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { busy = false; }
  }

  async function choose(body, message) {
    try {
      const { reviewable, path, ...decision } = body;
      const result = await post({ action: 'decide', ...decision });
      if (api.signal.aborted) return;
      status.textContent = result.status === 'recorded' ? message : (result.reason ?? result.status);
      if (result.status === 'recorded' && body.decision === 'accepted' && body.reviewable) openReview(body);
      await refresh();
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
  }

  function openReview({ managementId, path }) {
    document.dispatchEvent(new CustomEvent('aih-installed-accept', { detail: { managementId, path } }));
  }

  // Where an accepted update is reviewed: an authored change beside this panel, a Catalog item on Preview and verify.
  function nextStep(entry) {
    if (entry.update.kind === 'authored') {
      return api.role === 'individual' ? action('Review the accepted update', () => openReview({ managementId: entry.managementId, path: entry.update.path }))
        : hint('This host takes its project changes from an organization policy, so an authored change is not updated here.');
    }
    return link('Review this update on Preview and verify', api.route('preview'));
  }

  function decisionButtons(body) {
    const row = node('div', null, 'ix-buttons');
    row.append(action('Accept', () => choose({ ...body, decision: 'accepted' }, body.kind === 'suggestion' ? 'Accepted. The choice is kept; nothing was changed.'
      : body.reviewable ? 'Accepted. Review it before anything is applied.' : 'Accepted. The choice is kept. Nothing changes until you review the update where this panel points.')),
      action('Defer', () => choose({ ...body, decision: 'deferred' }, 'Deferred. The choice is kept with its version.')),
      action('Dismiss', () => choose({ ...body, decision: 'dismissed' }, 'Dismissed. The choice is kept with its version.')));
    return row;
  }

  function render(result) {
    recovery.clearActions();
    output.replaceChildren();
    kept.replaceChildren();
    if (result.status !== 'ready') { status.textContent = result.reason ?? result.status; return; }
    status.textContent = `Core inventory read (${result.observation}).` + (result.durable ? '' : ' This host cannot keep choices.');
    if (!result.installed.length) output.append(hint('Core reports no installed changes in this project.'));
    for (const entry of result.installed) {
      const details = node('details');
      details.open = true;
      details.append(node('summary', `${entry.managementId} · ${installStateLabel(entry.installState)} · ${updateText(entry.update)}`),
        facts([['Members', memberText(entry.members)], ['Last run', entry.lastRun ? `${entry.lastRun.outcome}${entry.lastRun.reason ? ' · ' + entry.lastRun.reason : ''}` : null],
          ['Update source', entry.update.kind + (entry.update.repository ? ' · ' + entry.update.repository : '') + (entry.update.path ? ' · ' + entry.update.path : '')],
          ['Installed version', entry.update.installedVersion], ['Offered version', entry.update.offeredVersion],
          ['Source status', entry.update.reason ?? (entry.update.state === 'current' ? 'The source offers the installed version.' : null)],
          ['Your choice', entry.decision ? `${entry.decision.decision} on ${entry.decision.recordedAt} for ${short(entry.decision.installedVersion)} → ${short(entry.decision.offeredVersion)}` : null]]));
      if (entry.installState === 'interrupted') details.append(interruptedExplanation(), recovery.actions(entry, 'project', result.project ?? project));
      else if (entry.update.state === 'available' && !entry.decision) details.append(decisionButtons({ kind: 'update', managementId: entry.managementId, path: entry.update.path,
        reviewable: entry.update.kind === 'authored' && api.role === 'individual' }));
      if (entry.update.state === 'available' && entry.decision?.decision === 'accepted') details.append(nextStep(entry));
      output.append(details);
    }
    if (result.suggestions.length) output.append(node('h4', 'Suggestions'));
    for (const suggestion of result.suggestions) {
      const box = section(suggestion.kind.replaceAll('-', ' ') + ' · ' + suggestion.managementId,
        facts([['Why this applies', suggestion.why], ['Scope', `${suggestion.scope.level} · ${suggestion.scope.managementId} · ${suggestion.scope.members} members`],
          ['Facts', JSON.stringify(suggestion.facts)],
          ['Your choice', suggestion.decision ? `${suggestion.decision.decision} on ${suggestion.decision.recordedAt}` : null],
          ['Trial', suggestion.trial ? `open since ${suggestion.trial.startedAt}${suggestion.trial.lastOutcome ? ' · ' + suggestion.trial.lastOutcome : ''}` : null]]));
      if (!suggestion.decision) {
        const buttons = decisionButtons({ kind: 'suggestion', managementId: suggestion.managementId, suggestionId: suggestion.id });
        if (!suggestion.trial) buttons.append(action('Try with this scope', async () => {
          const answer = await post({ action: 'trial', suggestionId: suggestion.id });
          status.textContent = answer.status === 'recorded' ? 'Trial recorded for this project only. Revisit it to see the outcome.' : (answer.reason ?? answer.status);
          await refresh();
        }));
        box.append(buttons);
      }
      output.append(box);
    }
    const rows = [...result.decisions.map(record => ({ record, label: `${record.kind} ${record.decision}` })), ...result.trials.map(record => ({ record, label: 'trial ' + record.status }))];
    if (rows.length) kept.append(node('h4', 'Kept choices and trials'));
    for (const { record, label } of rows) {
      const row = section(`${label} · ${record.managementId}`, facts([['Recorded', record.recordedAt ?? record.startedAt], ['Version', record.installedVersion ? `${short(record.installedVersion)} → ${short(record.offeredVersion)}` : record.baseline?.installedVersion ? short(record.baseline.installedVersion) : null],
        ['Provenance', provenanceText(record.provenance)], ['Reason', record.why ?? record.reason ?? null], ['Scope', record.scope]]));
      const outcome = hint('');
      row.append(action('Revisit', async () => {
        const answer = await post({ action: 'revisit', id: record.id });
        outcome.textContent = answer.status === 'ok' ? answer.outcome + ' (' + answer.revisitedAt + ')' : (answer.reason ?? answer.status);
      }), action('Clear this choice', async () => { await post({ action: 'clear', id: record.id }); await refresh(); }), outcome);
      kept.append(row);
    }
  }

  const check = action('Check updates and suggestions', refresh);
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Updates, suggestions and kept choices'),
    hint('Compares each installed change with the source it came from. A choice you make is kept with the version and source it answered.'),
    check, status, output, recovery.controls, kept);
  fetch(statusEndpoint, { signal: api.signal }).then(response => response.json()).then(result => {
    if (result.status === 'configured') project = result.project; else status.textContent = result.reason ?? 'The project folder is unavailable.';
  }).catch(() => {});
  document.addEventListener('aih-installed-changed', () => { void refresh(); }, { signal: api.signal });
  return panel;
}
