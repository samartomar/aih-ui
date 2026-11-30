import { action, checkbox, field, hint, node, section } from './dom.js';
import { reviewedChange } from './reviewed-change.js';

const labels = { ready: 'Core prepared the change for your review.', apply: 'Apply this reviewed change', cancel: 'Cancel this review',
  approve: 'I reviewed this change and approve it', applied: 'Core completed the reviewed change.',
  matched: 'Core completed the reviewed change and matched the reviewed files.' };

/** One operation with its own CLI target and project confirmation, reviewed like every other project change. */
export function operationPanel(api, { title, label, build, clients }) {
  const output = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const target = node('select');
  for (const client of clients) target.append(new Option(client.name, client.id));
  let project, confirmed = false;
  const change = reviewedChange(api, { output, status, labels, update: () => update(), request(extra) {
    const { scope = 'project', ...body } = build();
    return { client: target.value, scope, body: { items: [], files: [], acquire: acquisition.querySelector('input').checked, ...body, ...extra,
      binding: project, source: api.role === 'enterprise' ? api.published?.source : undefined } };
  } });
  const acquisition = checkbox('Allow fetching the pinned source files for this change', false, () => change.reset());
  const confirmation = checkbox('Confirm the project folder for this change', false, value => { confirmed = value; change.reset(); });
  const run = action(label, () => change.prepare());
  function update() {
    run.disabled = change.working || !project || !confirmed || !target.value;
    for (const control of [target, acquisition.querySelector('input'), confirmation.querySelector('input')]) control.disabled = change.working;
  }
  target.addEventListener('change', change.reset);
  update();
  const folder = hint('');
  fetch(change.endpoint, { signal: api.signal }).then(response => response.json()).then(value => {
    if (value.status === 'configured') { project = value.project; folder.textContent = 'Project folder: ' + project; }
    else folder.textContent = value.reason;
    update();
  }).catch(() => {});
  return { node: section(title, folder, field('CLI target for this change', target), confirmation, acquisition, run, status, output), reset: change.reset };
}
