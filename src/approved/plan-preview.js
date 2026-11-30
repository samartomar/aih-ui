import { action, checkbox, downloadJson, facts, field, hint, input, node, section } from './dom.js';
import { operationPanel } from './operation-panel.js';
import { operationList, planFindings } from './operation-review.js';
import { planResult } from './setup-plan.js';

const fold = (title, ...children) => {
  const details = node('details', null, 'ix-evidence-fold');
  details.append(node('summary', title), ...children);
  return details;
};
const endpointFor = role => role === 'individual' ? '/api/approved-personal' : '/api/approved-enterprise';

function profileFacts(row) {
  const { profile } = row;
  return facts([['Client profile version', profile.version], ['User-only support', JSON.stringify(profile.userOnly)],
    ['Agent file', profile.agentFile && JSON.stringify(profile.agentFile)],
    ['Hook events', profile.hookEvents ? Object.keys(profile.hookEvents).join(', ') : 'None published'],
    ['Edition folders', profile.editionPlaces ? JSON.stringify(profile.editionPlaces) : 'None published'],
    ['MCP settings', profile.mcp ? JSON.stringify(profile.mcp) : 'None published'],
    ['MCP fields', profile.mcpFile && JSON.stringify(profile.mcpFile)],
    ['Unsupported', profile.unsupported ? JSON.stringify(profile.unsupported) : 'None listed']]);
}

/** Plans the same choices for each CLI side by side. Planning writes nothing. */
export function planPreview(api, selected, clients, shared = {}) {
  const session = crypto.randomUUID();
  const output = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const names = shared.names ??= {};
  let ownPanel;
  const folder = input('', () => { output.replaceChildren(); ownPanel?.reset(); });
  const options = () => ({ ...(shared.copy && { copy: true }),
    ...(Object.values(names).some(Boolean) && { names: Object.fromEntries(Object.entries(names).filter(([, name]) => name)) }) });
  const notify = () => { output.replaceChildren(); ownPanel?.reset(); shared.changed?.(); };
  async function request(suffix, body) {
    const response = await fetch(endpointFor(api.role) + suffix, { method: 'POST', signal: api.signal,
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify(body) });
    return response.json();
  }
  const targets = clients.map(client => client.id);
  const body = own => own ? { items: [], folder: { path: folder.value.trim() } } : { items: selected.map(item => item.id) };
  async function preview(own) {
    if (own && !folder.value.trim()) { status.textContent = 'Enter a folder inside the configured project.'; return; }
    status.textContent = 'Planning for each CLI…';
    output.replaceChildren();
    try {
      const result = await request('-plan', { ...body(own), clients: targets, scope: api.draft.scope ?? 'project', ...options() });
      if (result.status !== 'ready') { status.textContent = result.reason ?? result.status; return; }
      status.textContent = 'Nothing was written. Compare the plan for each CLI.';
      output.append(facts([['Target project', result.project], ['Scope', result.scope]]));
      for (const row of result.clients) {
        const name = clients.find(client => client.id === row.client)?.name ?? row.client;
        const view = planResult({ name }, row.plan);
        output.append(section(name, facts([
          ['Source', row.source.kind === 'local' ? row.source.path : row.source.repository],
          ['Source digest', row.source.kind === 'local' ? row.source.fingerprint : row.source.commit ?? 'None · not checked against a Git commit'],
          ['Catalog data', row.plan.data ? row.plan.data.commit : 'None · own content'],
          ['Policy admission', row.admission && (row.admission.status !== 'ok' ? 'Not evaluated' : row.admission.admitted ? 'Admitted' : 'Denied')]]),
        ...planFindings(row.plan), operationList(row.operations), fold('What this client supports', profileFacts(row)), view));
      }
      if (result.combined) {
        const common = result.combined.operations.filter(entry => entry.clis.length > 1);
        output.append(section('Shared between CLIs', hint(common.length + ' steps are shared by more than one CLI.'),
          ...planFindings(result.combined.plan), operationList(result.combined.operations)));
      }
      for (const item of result.items ?? []) output.append(fold(item.id, facts([['Type', item.kind], ['User-only', item.userOnly ? 'Yes' : 'No'],
        ['Editions', item.editions.join(', ') || 'None'], ['Agent tools', item.agent?.tools?.join(', ')], ['Dependencies', item.dependencies.join(', ')],
        ...item.notices.map(notice => ['Notice · covers ' + notice.covers, notice.path + ' · ' + notice.sha256])])));
      output.append(action('Save plan preview', () => downloadJson('workbench-plan-preview.json', result)));
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    }
  }
  async function rendered() {
    status.textContent = 'Rendering twice from the pinned bytes…';
    output.replaceChildren();
    try {
      const result = await request('-render-check', { ...body(false), clients: targets, scope: api.draft.scope ?? 'project', ...options() });
      if (result.status !== 'ready') { status.textContent = result.reason ?? result.status; return; }
      status.textContent = 'Rendered steps checked. Nothing was written.';
      for (const row of result.clients) {
        const table = row.steps.map(step => section(step.path, facts([['Rendered SHA-256', step.sha256], ['Second render', step.identical ? 'Identical' : 'Different'],
          ['Source SHA-256', step.sourceSha256], ['Changed source bytes', step.alteredSource.status + ' · ' + step.alteredSource.code],
          ['Profile version', step.profiles.map(value => value.id + ' ' + value.version).join(', ')],
          ['Another profile version', step.otherProfile.status + ' · ' + step.otherProfile.code]])));
        output.append(section(row.client, ...(table.length ? table : [hint('This plan has no rendered steps.')])));
      }
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    }
  }
  const renames = selected.map(item => field('Install name for ' + item.title, input(names[item.itemId] ?? '', value => {
    names[item.itemId] = value.trim();
    notify();
  })));
  const previewAction = action('Preview plan for each CLI', () => preview(false));
  const renderAction = action('Check rendered bytes', rendered);
  previewAction.disabled = renderAction.disabled = !selected.length || !clients.length;
  const folderAction = action('Preview this folder', () => preview(true));
  folderAction.disabled = !clients.length;
  const ownFolder = field('Folder in this project with your own content', folder);
  const children = [checkbox('Place copies instead of links', shared.copy === true, value => { shared.copy = value; notify(); }),
    ...(renames.length ? [fold('Install names', hint('A different name resolves a clash. Leave a field empty to keep the published name.'), ...renames)] : []),
    previewAction, renderAction, ownFolder, folderAction, status, output];
  const panel = section('Plan preview', hint('Planning shows exact sources and targets. Nothing is written until you approve a Core review.'), ...children);
  if (api.role !== 'admin' && clients.length) {
    ownPanel = operationPanel(api, { label: 'Prepare this folder', clients,
      build() {
        if (!folder.value.trim()) throw Error('Enter a folder inside the configured project first.');
        return { folder: { path: folder.value.trim() }, scope: api.draft.scope ?? 'project', ...options() };
      } });
    panel.append(fold('Prepare your own folder', ownPanel.node));
  }
  return { node: panel, options };
}

/** A separately opened example. Its values are invented and it never contacts the host. */
export function simulatedExample() {
  return fold('Open a simulated example', section('Simulated example · nothing here is real',
    hint('This example is invented to show what a finished change looks like. It is not a receipt and no project was changed.'),
    facts([['Simulated outcome', 'applied'], ['Simulated file check', 'match'], ['Simulated run receipt', 'example-only'],
      ['Simulated change', 'Writes .claude/skills/example/SKILL.md']])));
}
