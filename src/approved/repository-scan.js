import { renderEvidenceMap } from './evidence-map.js';
import { evidenceDetails } from './scan.js';
import { action, checkbox, downloadJson, facts, field, fileField, hint, input, node, section } from './dom.js';

const format = 'aih-workbench-repository-scan/1';

function openReport(value) {
  if (value?.format !== format || !Array.isArray(value.results) || value.results.length > 1000 ||
    value.results.some(item => !item || typeof item.name !== 'string' || typeof item.status !== 'string' ||
      (item.findings != null && (!Array.isArray(item.findings) || item.findings.length > 5000 ||
        item.findings.some(finding => !finding || typeof finding !== 'object'))))) {
    throw new Error('Choose a repository Scan export from this Workbench.');
  }
  return value;
}

export function repositoryScan(host, api) {
  const folder = input('', () => {});
  const output = section();
  const status = hint('');
  status.setAttribute('role', 'status');
  const source = node('select');
  for (const [id, label] of [['folder', 'Local repository folder'], ['git', 'Public Git repository or item'],
    ['npm', 'Public npm MCP package'], ['npm-file', 'Local npm tarball'], ['remote', 'Remote MCP configuration'],
    ['items', 'Prepared item folders']]) source.append(new Option(label, id));
  const subject = input('', () => {});
  const ref = input('', () => {});
  const path = input('', () => {});
  const version = input('', () => {});
  const prepared = input('', () => {}, true);
  const kinds = ['skill', 'agent', 'command', 'rule', 'hook', 'mcp'];
  const tools = ['aih-trust-lint', 'skillspector', 'cisco'];
  const selectedKinds = new Set(), selectedTools = new Set();
  const itemKind = node('select');
  itemKind.append(new Option('Discover kinds at this path', ''), ...kinds.map(kind => new Option(kind)));
  const extra = node('div', null, 'ix-stack');
  const settings = node('details');
  settings.append(node('summary', 'Scan source and coverage options'), field('Source type', source), extra);
  const kindGroup = node('fieldset');
  kindGroup.append(node('legend', 'Content kinds Â· all when empty'),
    ...kinds.map(kind => checkbox(kind, false, checked => checked ? selectedKinds.add(kind) : selectedKinds.delete(kind))));
  const toolGroup = node('fieldset');
  toolGroup.append(node('legend', 'Static analyzers Â· Scan defaults when empty'),
    ...tools.map(tool => checkbox(tool, false, checked => checked ? selectedTools.add(tool) : selectedTools.delete(tool))));
  settings.append(kindGroup, toolGroup);
  function updateSource() {
    const type = source.value;
    const labels = { git: 'HTTPS repository URL', npm: 'Package name', 'npm-file': 'Local tarball path', remote: 'MCP URL' };
    if (type === 'folder') extra.replaceChildren();
    else if (type === 'items') extra.replaceChildren(field('Absolute item folders, one per line', prepared));
    else extra.replaceChildren(field(labels[type], subject));
    if (type === 'git') extra.append(field('Requested Git ref', ref), field('Source-relative item path', path), field('Item kind', itemKind),
      hint('Use an HTTPS repository on GitHub, GitLab, Bitbucket or Codeberg. Scan fetches it before assessing the files.'));
    if (type === 'npm') extra.append(field('Exact package version', version), hint('Scan fetches this version and checks its tarball integrity.'));
    if (type === 'remote') extra.append(hint('Scan reads the MCP configuration only. The URL is not contacted.'));
    localFolder.hidden = type !== 'folder';
    updateSubmit();
  }
  function updateSubmit() {
    const value = (source.value === 'folder' ? folder : source.value === 'items' ? prepared : subject).value.trim();
    submit.disabled = !value || submit.dataset.running === 'true';
  }
  function request() {
    const type = source.value;
    const value = subject.value.trim();
    const common = { kinds: [...selectedKinds], tools: [...selectedTools] };
    if (type === 'folder') return { ...common, folder: folder.value.trim() };
    if (type === 'items') return { ...common, items: prepared.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .map((path, index) => ({ path, label: 'Item ' + (index + 1) })) };
    const descriptor = {
      git: { repo: value, ref: ref.value.trim(), path: path.value.trim(), kind: itemKind.value },
      npm: { package: value, version: version.value.trim() },
      'npm-file': { path: value }, remote: { url: value },
    }[type];
    return { ...common, source: { type, ...descriptor } };
  }
  let results;
  api.signal.addEventListener('abort', () => results?.abort(), { once: true });

  function show(report, imported) {
    results?.abort();
    results = new AbortController();
    status.textContent = [report.results.length + ' items reported', report.status, report.reason].filter(Boolean).join(' Â· ');
    output.replaceChildren(node('h3', 'Scan results'));
    if (imported === 'native') output.append(hint('Scan checked the saved summaries and matched the supplied SARIF. Publisher identity is unverified.'));
    else if (imported) output.append(hint('Imported Workbench export Â· original Scan artifacts were not verified.'));
    else output.append(facts([['Mode', report.mode], ['Origin', report.origin],
      ['Acquisition', report.acquisition ? report.acquisition.type + (report.acquisition.fetched ? ' Â· fetched' : ' Â· local input') : null]]));
    if (report.rollup) {
      const rollup = report.rollup;
      const counts = values => Object.entries(values ?? {}).map(([kind, count]) => kind + ' ' + count).join(', ') || 'None';
      output.append(facts([['Overall label', rollup.label], ['Overall coverage', rollup.coverage], ['Coverage reason', rollup.reason],
        ['Found by kind', counts(rollup.found)], ['Not selected', counts(rollup.notSelected)], ['Remaining files', rollup.remainingFiles]]));
    }
    for (const item of report.results) {
      const details = node('details');
      details.append(node('summary', item.name + ' Â· ' + (item.label ?? item.status)));
      if (item.source) details.append(facts([['Source', item.source.repo ?? item.source.package ?? item.source.url], ['Requested ref', item.source.ref],
        ['Resolved commit', item.source.commit], ['Source path', item.source.item], ['Package version', item.source.version],
        ['Tarball SHA-256', item.source.tarballSha256], ['Content kind', item.kind]]));
      if (item.coverage || item.reason) details.append(hint(item.reason || item.coverage + ' coverage'));
      if (item.notes?.length) details.append(...item.notes.map(hint));
      if (item.summary && imported !== true) details.append(...evidenceDetails({ assessment: { summary: item.summary, findings: item.findings,
        ...(item.findingProblems?.length ? { findingsStatus: 'partial', findingProblems: item.findingProblems } : {}) },
        authentication: 'not-verified', ...(imported ? { acquisition: 'supplied' } : {}),
      }, { mapSignal: results.signal }));
      else if (item.findings?.length) details.append(renderEvidenceMap(item.findings, results.signal));
      output.append(details);
    }
    const { archive, ...presentation } = report;
    output.append(action('Export scan results', () => downloadJson('repository-scan.json', { ...presentation, format })));
    if (archive) output.append(action('Export original Scan archive', () => downloadJson('repository-scan-originals.json', archive)));
  }

  const submit = action('Scan repository', async () => {
    submit.disabled = true;
    submit.dataset.running = 'true';
    status.textContent = 'Scanning the selected sourceâ€¦';
    try {
      const response = await fetch('/api/repository-scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request()),
        signal: api.signal,
      });
      const report = await response.json();
      if (api.signal.aborted) return;
      if (!response.ok || !Array.isArray(report.results)) throw new Error(report.reason || 'The scanner could not read this folder.');
      show(report, false);
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally {
      delete submit.dataset.running;
      updateSubmit();
    }
  }, true);
  const localFolder = field('Local repository folder', folder);
  source.addEventListener('change', updateSource);
  for (const control of [subject, folder, prepared]) control.addEventListener('input', updateSubmit);
  updateSource();
  const picker = fileField('Open a saved Workbench Scan export', '.json,application/json', async file => {
    if (submit.dataset.running === 'true') throw new Error('Wait for the repository scan to finish before opening an export.');
    if (file.size > 16 * 1024 * 1024) throw new Error('Choose a Workbench Scan export smaller than 16 MB.');
    show(openReport(JSON.parse(await file.text())), true);
  }, message => { status.textContent = message; });
  const native = node('input');
  native.type = 'file';
  native.multiple = true;
  native.accept = '.json,.sarif,application/json';
  native.addEventListener('change', async () => {
    const files = Array.from(native.files);
    native.value = '';
    if (!files.length || submit.dataset.running === 'true') return;
    submit.dataset.running = 'true';
    submit.disabled = true;
    native.disabled = true;
    status.textContent = 'Checking saved Scan evidenceâ€¦';
    try {
      if (files.reduce((total, file) => total + file.size, 0) > 16 * 1024 * 1024) {
        throw new Error('Choose a Scan archive or files totaling no more than 16 MB.');
      }
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const documents = await Promise.all(files.map(async file => decoder.decode(await file.arrayBuffer())));
      const response = await fetch('/api/repository-scan-import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: documents }), signal: api.signal,
      });
      const report = await response.json();
      if (!response.ok || !Array.isArray(report.results)) throw new Error(report.reason || 'Scan could not read this report.');
      if (!api.signal.aborted) show(report, 'native');
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally {
      delete submit.dataset.running;
      updateSubmit();
      native.disabled = false;
    }
  });
  host.append(section('Scan your repository', localFolder, settings, submit, picker,
    field('Open a Scan summary with SARIF or a Workbench archive', native), status, output));
}
