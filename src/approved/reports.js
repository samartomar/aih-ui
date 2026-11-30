import { inputIdentities } from './input-identities.js';
import { renderDesignSample, renderWorkbenchOverview } from '../report/render.js';
import { action, download, facts, field, fileField, hint, link, node, section } from './dom.js';
import { nativeClientPanel } from './native-client.js';

const themeStyles = Promise.all(['/styles/tokens.css', '/styles/approved-report.css'].map(path =>
  fetch(path).then(response => response.ok ? response.text() : '').catch(() => ''))).then(files => files.join('\n'));
const theme = () => document.documentElement.dataset.workbenchTheme === 'light' ? 'light' : 'dark';

async function themed(html) {
  const styles = await themeStyles;
  return html.replace('<html lang="en">', '<html lang="en" data-v9-report data-theme="' + theme() + '">')
    .replace('</head>', () => '<style>' + styles + '</style></head>');
}

async function post(path, body, signal) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.diagnostics?.map(row => row.message).join(' ') || result.problems?.map(row => row.message).join(' ') ||
    result.reason || 'Core did not accept this request.');
  return result;
}

function disclosure(title, ...children) {
  const details = node('details');
  details.append(node('summary', title), ...children);
  return details;
}

function claimSetControl(api) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div');
  const field = fileField('Core claim set', '.json,application/json', async file => {
    const { projection } = await post('/api/report-claims', await file.arrayBuffer(), api.signal);
    if (api.signal.aborted) return;
    status.textContent = file.name + ' · projected by Core';
    output.replaceChildren(facts([
      ['Claim format', projection.source?.schema],
      ['Projected claims', projection.claims?.length],
      ['Calculated measures', projection.calculations?.length],
    ]));
    const groups = node('dl', null, 'ix-summary');
    for (const claim of projection.claims ?? []) {
      const row = node('div');
      row.append(node('dt', claim.measure ?? claim.id), node('dd', JSON.stringify(claim)));
      groups.append(row);
    }
    if (groups.childElementCount) output.append(disclosure('Projected claim details', groups));
    if (projection.calculations?.length) output.append(disclosure('Core calculations', node('pre', JSON.stringify(projection.calculations, null, 2))));
    else output.append(hint('No supported metric has a recorded measurement in this claim set.'));
  }, message => { if (!api.signal.aborted) status.textContent = message; });
  return disclosure('Review supplied claims', field, status, output);
}

function assessmentControl(api, assessment) {
  const groups = new Map();
  const visible = new Map(api.currentData().items.map(item => [item.id, item]));
  for (const row of assessment?.assessments ?? []) {
    const item = visible.get(row.id);
    if (!item) continue;
    const label = row.status === 'read' ? row.label ?? 'Label unavailable' :
      ({ missing: 'Missing summary', 'no-key': 'No supported Scan key' }[row.status] ?? 'Unreadable summary');
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(item);
  }
  return [...groups].map(([label, items]) => {
    const list = node('ul');
    for (const item of items) {
      const row = node('li');
      const step = api.role === 'admin' ? 'scan' : 'self-scan';
      row.append(link([item.title, item.frameworkName].filter(Boolean).join(' · '), api.route(step) + '/' + encodeURIComponent(item.id), ''));
      list.append(row);
    }
    return disclosure(label + ' · ' + items.length, list);
  });
}

export function renderReports(host, api) {
  const status = hint('Open a Core snapshot to show its saved evidence in the V9 report.');
  status.setAttribute('role', 'status');
  function reportFrame() {
    const element = node('iframe', null, 'ix-v9-frame');
    element.title = 'V9 report snapshot';
    element.setAttribute('sandbox', 'allow-scripts');
    return element;
  }
  let frame = reportFrame();
  let snapshot, saved, savedJson, assessment, rendering = false, request = 0;
  const overview = () => {
    const data = api.currentData();
    return renderWorkbenchOverview({
      catalog: api.role !== 'enterprise' && data.gaps.catalog && !data.items.length ? null : data.items,
      clients: data.gaps.clients ? null : data.clients,
      tools: data.gaps.tools ? null : data.tools,
      packages: data.packages, assessment,
    }, 'V9 Developer Console');
  };
  let documentHtml = overview();
  let visible = false;
  window.addEventListener('aih-workbench-data', () => {
    if (!visible && !saved && !rendering) show(overview());
  }, { signal: api.signal });

  async function show(html) {
    documentHtml = html;
    const decorated = await themed(html);
    if (documentHtml === html && frame.isConnected) {
      const next = reportFrame();
      next.srcdoc = decorated;
      frame.replaceWith(next);
      frame = next;
    }
    return decorated;
  }

  function updateTheme() {
    if (frame.isConnected) show(documentHtml);
    else viewObserver.disconnect();
  }
  const viewObserver = new MutationObserver(updateTheme);
  viewObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-workbench-theme'] });
  api.signal.addEventListener('abort', () => viewObserver.disconnect(), { once: true });
  const showcase = action('View labelled design sample', async () => {
    visible = !visible;
    showcase.textContent = visible ? 'Close design sample' : 'View labelled design sample';
    const html = visible ? renderDesignSample('V9 Developer Console') : saved ?? overview();
    await show(html);
  });
  const save = action('Save HTML', async () => download('workbench-report.html', await themed(saved), 'application/octet-stream'));
  const saveJson = action('Save snapshot JSON', () => download('workbench-diagnostics.json', savedJson));
  async function renderSnapshot(path, file) {
    const current = ++request;
    render.disabled = true;
    capture.disabled = true;
    rendering = true;
    try {
      const result = await post(path, file ? await file.arrayBuffer() : '{}', api.signal);
      if (current !== request) return;
      if (result.status !== 'ok' || typeof result.html !== 'string') {
        throw new Error(result.diagnostics?.map(entry => entry.message).join(' ') || 'The snapshot could not be rendered.');
      }
      saved = result.html;
      savedJson = result.json;
      visible = false;
      showcase.textContent = 'View labelled design sample';
      await show(saved);
      save.hidden = false;
      saveJson.hidden = !savedJson;
      status.textContent = (file ? 'Saved snapshot' : 'Offline capture') + ' · validated by Core ' + result.coreVersion;
    } catch (error) {
      if (current === request && !api.signal.aborted) status.textContent = error.message;
    } finally {
      if (current === request) { render.disabled = !snapshot; capture.disabled = false; rendering = false; }
    }
  }
  const render = action('Render snapshot', () => renderSnapshot('/api/report-render', snapshot), true);
  const capture = action('Capture offline diagnostics', () => renderSnapshot('/api/report-capture'));
  render.disabled = true;
  save.hidden = true;
  saveJson.hidden = true;
  const toolbar = node('div', null, 'ix-v9-toolbar');
  const controls = node('details', null, 'ix-v9-file-controls');
  const body = node('div', null, 'ix-v9-file-body');
  body.append(fileField('Core report snapshot', '.json,application/json', file => {
    snapshot = file;
    render.disabled = rendering;
    status.textContent = file.name + ' is ready for validation.';
  }, api.status));
  const buttons = node('div', null, 'ix-buttons');
  buttons.append(render, capture, saveJson, save, showcase, link('Machine checks', api.route('diagnostics')));
  const assessed = disclosure('Browse Catalog evidence groups');
  assessed.hidden = true;
  body.append(buttons, claimSetControl(api), assessed);
  controls.append(node('summary', 'Report controls'), body);
  toolbar.append(controls);
  status.className = 'ix-hint ix-v9-status';
  host.append(toolbar, status, frame);
  show(documentHtml);
  fetch('/api/approved-assessments', { signal: api.signal })
    .then(response => response.ok ? response.json() : { status: 'unavailable', reason: 'No Catalog Scan assessment endpoint is available on this host.' })
    .then(value => {
      if (api.signal.aborted) return;
      assessment = value;
      const groups = assessmentControl(api, assessment);
      assessed.append(...groups);
      assessed.hidden = !groups.length;
      if (!visible && !saved && !rendering) show(overview());
    }).catch(() => {
      if (api.signal.aborted) return;
      assessment = { status: 'unavailable', reason: 'The Catalog Scan assessment request failed.' };
      if (!visible && !saved && !rendering) show(overview());
    });
}

// Show readable text only: a string, and nothing for an object or an empty value.
const readable = value => typeof value === 'string' && /[\p{L}\p{N}]/u.test(value) ? value.trim() : null;

export function diagnosticLines(answer) {
  const lines = [...(answer?.observations ?? []).map(row => readable(row?.detail)),
    ...(answer?.diagnostics ?? []).map(row => readable(row?.message) ?? readable(row?.reason))];
  return [...new Set(lines.filter(Boolean))];
}

export function renderDiagnostics(host, api) {
  const result = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const inspect = action('Inspect this machine', async () => {
    inspect.disabled = true;
    const answer = await api.data.inspectTools();
    if (api.signal.aborted) return;
    inspect.disabled = false;
    if (answer.state !== 'inspected') {
      status.textContent = answer.reason ?? 'Core inspection is unavailable.';
      return;
    }
    status.textContent = 'Core inspection finished.';
    result.replaceChildren(facts([
      ['Inspection result', answer.status],
      ['Core version', answer.package?.version ?? api.data.packages?.core?.version],
    ]));
    const tools = node('ul');
    for (const tool of answer.tools ?? []) {
      const label = tool.label ?? tool.id;
      const status = tool.state ?? tool.host?.status;
      const selection = tool.selection === 'requested' ? 'requested check' : undefined;
      const version = tool.version ?? tool.host?.installedVersion?.version;
      tools.append(node('li', [label, status, selection, version].filter(Boolean).join(' · ')));
    }
    if (tools.childElementCount) result.append(node('h4', 'Tool states'), tools);
    if (answer.checks?.length) {
      const checks = node('ul');
      for (const check of answer.checks) checks.append(node('li', [check.id, check.outcome, check.reason, check.detail].filter(Boolean).join(' · ')));
      result.append(node('h4', 'Checks and reasons'), checks);
    }
    const observations = diagnosticLines(answer);
    if (observations.length) {
      const list = node('ul');
      for (const observation of observations) list.append(node('li', observation));
      result.append(node('h4', 'Observations and diagnostics'), list);
    }
    for (const item of answer.guidance ?? []) {
      const steps = node('ol');
      for (const step of item.steps) steps.append(node('li', step));
      result.append(disclosure(item.summary ?? item.id, steps));
    }
    if (answer.supportMarkdown) result.append(action('Save support summary Markdown', () =>
      download('workbench-support.md', answer.supportMarkdown, 'text/markdown;charset=utf-8')));
  }, true);
  inspect.disabled = !api.data.inspectTools;
  const scope = api.data.hostMode === 'read-only'
    ? 'Core checks Node and Git offline and reports the tool states it observes.'
    : 'Core reads the available host and tool observations.';
  const machine = section('Machine checks', hint(scope), inspect, status, result);
  host.append(machine, section('Reports', link('Open a saved V9 snapshot', api.route('reports'))));
  host.append(coreDiagnosticsControls(api));
  if (api.data.hostMode === 'read-only') host.append(inputIdentities(api));
  if (api.data.hostMode === 'read-only' && api.role !== 'admin') host.append(nativeClientPanel(api));
  if (api.data.hostMode === 'legacy') {
    fetch('/api/readiness-report', { signal: api.signal }).then(response => {
      if (response.ok && !api.signal.aborted) machine.append(link('Open machine readiness', '/readiness.html'),
        link('Open machine readiness report', '/report.html'));
    }).catch(() => {});
  }
}

function coreDiagnosticsControls(api) {
  const run = input => post('/api/report-diagnostics', JSON.stringify(input), api.signal);
  const result = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const command = node('select');
  for (const name of ['inspect', 'validate', 'report', 'repair', 'export-ca', 'check-files', 'verify-client']) command.append(new Option(name));
  const help = action('Open command help', async () => {
    try {
      const answer = await run({ action: 'help', command: command.value });
      if (answer.status !== 'ok') throw new Error(answer.reason);
      result.replaceChildren(node('pre', answer.help));
      status.textContent = 'Command help from Core ' + answer.version + '.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
  });
  const project = action('Inspect project facts', async () => {
    try {
      const answer = await run({ action: 'project' });
      if (!answer.facts) throw new Error(answer.reason ?? 'Core could not detect project facts.');
      result.replaceChildren(facts(answer.facts.map(row => [row.field,
        (typeof row.value === 'string' ? row.value : JSON.stringify(row.value)) + ' · ' + row.confidence])));
      status.textContent = answer.facts.length ? 'Project facts from Core.' : 'Core returned no project facts.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
  });
  const documentKind = node('select');
  for (const [id, label] of [['snapshot', 'Diagnostic snapshot'], ['organization', 'Organization policy']]) documentKind.append(new Option(label, id));
  const file = fileField('Validate a Core document', '.json,application/json', async selected => {
    if (selected.size > 2_097_152) throw new Error('Choose a document up to 2 MB.');
    const answer = await run({ action: 'document', kind: documentKind.value, text: await selected.text() });
    const diagnostics = [...(answer.problems ?? []), ...(answer.diagnostics ?? [])];
    result.replaceChildren(...diagnostics.map(row => hint(row.message ?? row.reason)));
    status.textContent = selected.name + ' · ' + (answer.status ?? 'unknown') + (answer.reason ? ' · ' + answer.reason : '') + '.';
  }, message => { if (!api.signal.aborted) status.textContent = message; });
  const tools = disclosure('Core commands and documents', field('Core command', command), help, project,
    field('Document type', documentKind), file, status, result);
  return section('Core diagnostics', tools, repairControls(api, run),
    disclosure('Activity and outbound access',
      hint('Machine inspection and snapshot capture use offline checks. Saved report validation and viewing Catalog evidence read local files.'),
      hint('Organization GitHub requests and public Scan acquisitions can use the network when started. Client usage and workspace-wide telemetry are unavailable here.')));
}

function repairControls(api, run) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const inspection = node('div', null, 'ix-stack');
  const inspectStatus = hint('');
  inspectStatus.setAttribute('role', 'status');
  const repair = node('select');
  const target = node('select');
  const route = node('select');
  route.append(new Option('File', 'file'), new Option('Native', 'native'));
  const certificate = node('input');
  certificate.type = 'file';
  certificate.accept = '.pem,.cer,.crt,application/x-pem-file';
  const certificateHint = hint('Optional PEM file containing only public CA certificates, up to 64 KiB. Without a file, Core uses OS trust.');
  certificateHint.id = 'ix-repair-certificate-hint';
  certificate.setAttribute('aria-describedby', certificateHint.id);
  const certificateGroup = node('div', null, 'ix-stack');
  const clearCertificate = action('Clear certificate', () => { certificate.value = ''; resetPreview(); });
  clearCertificate.hidden = true;
  certificateGroup.append(field('Public CA certificate (PEM)', certificate), certificateHint, clearCertificate);
  let definitions = [];
  const inspect = action('Inspect effective trust', async () => {
    controlsFieldset.disabled = true;
    inspectStatus.textContent = 'Inspecting Node.js, npm and the selected target offline…';
    inspection.replaceChildren();
    try {
      const answer = await run({ action: 'repair-inspect', repair: repair.value, target: target.value });
      if (answer.status !== 'ok') throw new Error(answer.reason ?? 'Core could not inspect effective trust.');
      inspectStatus.textContent = 'Offline trust inspection · ' + answer.observation;
      const items = node('ul');
      for (const check of answer.checks ?? []) items.append(node('li', [check.id, check.outcome, check.reason, check.detail].filter(Boolean).join(' · ')));
      for (const text of diagnosticLines(answer)) items.append(node('li', text));
      inspection.append(items);
    } catch (error) { if (!api.signal.aborted) inspectStatus.textContent = error.message; }
    finally { controlsFieldset.disabled = false; }
  });
  const preview = action('Preview repair', async () => {
    controlsFieldset.disabled = true;
    status.textContent = 'Preparing the offline repair review…';
    output.replaceChildren();
    try {
      const file = route.value === 'file' ? certificate.files[0] : undefined;
      if (file && file.size > 64 * 1024) {
        certificate.setAttribute('aria-invalid', 'true');
        status.textContent = 'Choose a public CA certificate file up to 64 KiB.';
        controlsFieldset.disabled = false;
        certificate.focus();
        return;
      }
      const answer = await run({ action: 'repair', repair: repair.value, target: target.value, route: route.value,
        ...(file && { certificate: await file.text() }) });
      if (api.signal.aborted) return;
      const review = answer.review;
      status.textContent = ['Core preparation', answer.status, answer.reason ?? answer.code, 'Preview only'].filter(Boolean).join(' · ');
      if (answer.code === 'CERTIFICATE_INPUT_INVALID') {
        certificate.setAttribute('aria-invalid', 'true');
        controlsFieldset.disabled = false;
        certificate.focus();
      }
      if (review) {
        output.append(facts([['Repair', review.environment?.repair], ['Targets', review.environment?.targets?.join(', ')],
          ['Route', review.environment?.route], ['Network', review.environment?.network], ['Review digest', review.reviewDigest]]));
        const trust = review.environment?.facts?.trust;
        if (trust) output.append(disclosure('Trust sources and target admission', node('pre', JSON.stringify({ targets: trust.targets, sources: trust.sources }, null, 2))));
        if (trust?.certificates?.length || trust?.outputs?.length) output.append(disclosure('Proposed certificate changes',
          node('pre', JSON.stringify({ certificates: trust.certificates, outputs: trust.outputs }, null, 2))));
        if (review.steps?.length) output.append(disclosure('Proposed changes and checks', node('pre', JSON.stringify(review.steps, null, 2))));
      }
      for (const problem of answer.problems ?? []) output.append(hint(problem.message ?? problem.reason));
      for (const guidance of answer.guidance?.items ?? []) output.append(hint(guidance.summary));
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { controlsFieldset.disabled = false; }
  });
  function resetPreview() {
    certificateGroup.hidden = route.value !== 'file';
    clearCertificate.hidden = !certificate.files.length;
    certificate.removeAttribute('aria-invalid');
    status.textContent = '';
    output.replaceChildren();
  }
  function resetInspection() {
    inspectStatus.textContent = '';
    inspection.replaceChildren();
    resetPreview();
  }
  function pickTargets() {
    const selected = definitions.find(entry => entry.id === repair.value);
    target.replaceChildren(...(selected?.targets ?? []).map(id => new Option(id)));
    preview.disabled = !target.value;
    inspect.disabled = !target.value;
    resetInspection();
  }
  repair.addEventListener('change', pickTargets);
  target.addEventListener('change', resetInspection);
  route.addEventListener('change', resetPreview);
  certificate.addEventListener('change', resetPreview);
  preview.disabled = true;
  inspect.disabled = true;
  const platform = node('div', null, 'ix-stack');
  const controlsFieldset = node('fieldset', null, 'ix-stack');
  controlsFieldset.append(node('legend', 'Repair inputs'), field('Repair', repair), field('Target', target), field('Trust route', route), certificateGroup,
    inspect, inspectStatus, inspection, preview, status, output);
  const controls = disclosure('Trust repair preview', platform, controlsFieldset);
  controls.addEventListener('toggle', async () => {
    if (!controls.open || definitions.length) return;
    try {
      const answer = await run({ action: 'definitions' });
      if (answer.status !== 'ok') throw new Error(answer.reason ?? 'Published repair definitions are unavailable.');
      definitions = answer.repairs;
      repair.replaceChildren(...definitions.map(entry => new Option(entry.id)));
      pickTargets();
      platform.replaceChildren(facts([['Host', [answer.platform.os, answer.platform.release, answer.platform.architecture].join(' · ')]]));
      const list = node('ul');
      for (const cell of answer.capabilities) list.append(node('li',
        [cell.definitionId, cell.target, cell.route, cell.platform.release, cell.projection].filter(Boolean).join(' · ')));
      if (list.childElementCount) platform.append(disclosure('Published offline capabilities for this platform family', list));
      else platform.append(hint('Core published no offline trust capabilities for this platform family.'));
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
  });
  return controls;
}
