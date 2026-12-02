import { action, facts, field, hint, node, section } from './dom.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const platformText = platform => platform ? [platform.os, platform.arch, platform.execution].filter(Boolean).join(' · ') : null;
const comparisonText = {
  matches: 'Matches the recorded plugin and unchanged installed files.',
  differs: 'The installed files or reported plugin differ from the recorded plugin.',
  'another-version': 'The client reported loading another version.',
  'not-observed': 'Not observed.',
};

export function programEvidence(program) {
  if (!program) return [];
  const { path, sha256 } = program;
  const limit = path && sha256
    ? 'The path and SHA-256 identify the program file Core checked. They do not prove which program it is.'
    : 'The ' + (path ? 'path' : 'SHA-256') + ' alone does not prove which program it is.';
  return [facts([['Program path', path], ['Program SHA-256', sha256]]), hint(limit)];
}

export function pluginComparison(result) {
  const view = node('div', null, 'ix-stack');
  view.append(node('h4', 'Plugin comparison'));
  if (!result.managedPlugins?.length) {
    view.append(facts([['Comparison', comparisonText['not-observed']], ['Loaded version', 'Not reported']]));
    return view;
  }
  for (const plugin of result.managedPlugins) {
    view.append(node('h5', plugin.managementId), facts([
      ['Comparison', comparisonText[plugin.comparison] ?? comparisonText['not-observed']],
      ['Loaded version', plugin.loaded?.version ?? 'Not reported'],
      ['Native observation', plugin.status === 'reported-from-managed-folder' ? 'Reported by the client from the installed folder' : 'Not confirmed by the client'],
      ['Client source', plugin.plugin],
      ['Expected plugin', plugin.expected && [plugin.expected.name, plugin.expected.version].filter(Boolean).join(' ')],
      ['Loaded plugin', plugin.loaded?.name],
      ['Installed file states', plugin.files && Object.entries(plugin.files).filter(([, count]) => count).map(([name, count]) => `${count} ${name}`).join(', ')],
      ['Comparison detail', (plugin.comparison === 'not-observed' || !plugin.expected) ? plugin.pinnedContent : null],
    ]));
  }
  return view;
}

// Native client loading, observed without a model request, and the verification definitions Core publishes for each tool.
// A definition is `admitted` or `candidate`; running a verification starts a client session, so this panel only lists
// what Core would use and refuses to start one.
export function nativeClientPanel(api) {
  const personal = api.role === 'individual';
  const base = personal ? '/api/approved-personal' : '/api/approved-enterprise';
  const tool = node('select');
  for (const client of api.data.clients ?? []) tool.append(new Option(client.name, client.id));
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  let project, source, busy = false;

  async function observe() {
    if (busy || !project) return;
    busy = true;
    output.replaceChildren();
    status.textContent = 'Asking the client which plugins it loads. No prompt or model request is made.';
    try {
      const response = await fetch(base + '-observe-native', { method: 'POST', signal: api.signal,
        headers: { 'content-type': 'application/json', 'x-aih-client': crypto.randomUUID() }, body: JSON.stringify({ client: tool.value, binding: project, source }) });
      const result = await response.json();
      if (api.signal.aborted) return;
      render(result);
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { busy = false; }
  }

  function render(result) {
    status.textContent = 'Native client check finished.';
    output.append(facts([['Loading observation', result.status], ['Client', result.client], ['Proof scope', result.scope],
      ['Host platform', result.host && result.host.os + ' ' + result.host.arch], ['Hooks', result.hooks], ['MCP', result.mcp],
      ['Model turn', result.modelTurnRequested === false ? 'No model turn requested' : null], ['Installed file observation', result.fileObservation]]),
      ...programEvidence(result.program));
    if (result.reason) output.append(hint(result.reason));
    if (result.definitions?.length) {
      output.append(node('h4', 'Core verification definitions for this tool'),
        list(result.definitions.map(definition => [definition.id, definition.state === 'admitted' ? 'admitted' : definition.state + ' (not admitted)', platformText(definition.platform),
          'client ' + (definition.clientVersions ?? []).join(', '), definition.platform?.os === result.host?.os ? 'matches this host' : 'another platform'].filter(Boolean).join(' · '))));
    } else output.append(hint('Core publishes no verification definition for this tool.'));
    if (result.status === 'observed') {
      output.append(node('h4', 'Plugins the client reports'), list(result.plugins.map(plugin => [plugin.name, plugin.source, plugin.version, plugin.builtin ? 'built in' : plugin.path].filter(Boolean).join(' · '))));
    }
    output.append(pluginComparison(result));
    if (result.status === 'observed') output.append(hint('Project files and native loading are separate checks. This check reads plugin control state only; the first task was not run.'));
    output.append(section('Native verification run', hint('Not run from this screen: a verification starts a client session that would request a model turn. Core\'s definitions above show which platform and client versions it would use and whether each is admitted.')));
  }

  const check = action('Check native client loading', observe, true);
  check.disabled = true;
  const panel = section('Native client loading and verification', field('Tool', tool), check, status, output);
  fetch(base, { signal: api.signal }).then(response => response.json()).then(result => {
    if (result.status === 'configured') { project = result.project; check.disabled = false; }
    else status.textContent = result.reason ?? 'The project folder is unavailable.';
  }).catch(() => {});
  if (!personal) fetch('/api/enterprise/github/policy', { signal: api.signal }).then(response => response.json()).then(result => { source = result.source; }).catch(() => {});
  return panel;
}
