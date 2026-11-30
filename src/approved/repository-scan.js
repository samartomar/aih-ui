import { renderEvidenceMap } from './evidence-map.js';
import { evidenceDetails } from './scan.js';
import { action, checkbox, downloadJson, facts, field, fileField, hint, input, node, section } from './dom.js';
import { orgSelfScan } from './org-self-scan.js';
import { advisoryPanel } from './scan-advisories.js';
import { scanCoverage } from './scan-coverage.js';
import { outputView, retainedRuns } from './scan-output.js';
import { coverageNote, notRunNotice, toolOutcome } from './scan-trust.js';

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

function targetOf(line) {
  if (line.startsWith('npm-file:')) return { type: 'npm-file', path: line.slice(9) };
  if (line.startsWith('mcp-url:')) return { type: 'remote', url: line.slice(8) };
  if (line.startsWith('npm:')) {
    const at = line.lastIndexOf('@');
    return { type: 'npm', package: line.slice(4, at > 4 ? at : undefined), version: at > 4 ? line.slice(at + 1) : '' };
  }
  if (/^https:\/\//.test(line)) { const [repo, ref] = line.split(/\s+/); return { type: 'git', repo, ...(ref ? { ref } : {}) }; }
  return { type: 'folder', path: line };
}

export function repositoryScan(host, api) {
  const folder = input('', () => {});
  const output = section();
  const status = hint('');
  status.setAttribute('role', 'status');
  status.dataset.scanStatus = 'true';
  const source = node('select');
  for (const [id, label] of [['folder', 'Local repository folder'], ['git', 'Public Git repository or item'],
    ['npm', 'Public npm MCP package'], ['npm-file', 'Local npm tarball'], ['remote', 'Remote MCP configuration'],
    ['items', 'Prepared item folders'], ['targets', 'Several targets in one output folder']]) source.append(new Option(label, id));
  const subject = input('', () => {});
  const ref = input('', () => {});
  const path = input('', () => {});
  const version = input('', () => {});
  const prepared = input('', () => {}, true);
  const several = input('', () => {}, true);
  several.placeholder = 'One target per line: an absolute folder, npm-file:<tarball>, npm:<name>@<version>, mcp-url:<url>, or https://github.com/owner/repo [ref]';
  const mode = node('select');
  mode.append(new Option('Static analysis only (no content leaves this machine)', 'static'), new Option('Static and AI analysis', 'ai'));
  // Consent is given to what the host lists below (the exact targets and the provider), not to a bare checkbox. The host issues a one-use token for that list.
  let consentToken = null;
  const offered = node('ul', null, 'ix-evidence-files');
  const provider = hint('');
  const aiOption = mode.querySelector('option[value="ai"]');
  const consent = checkbox('Send the scanned content to the provider and targets listed here', false, checked => {
    consentToken = null;
    offered.replaceChildren();
    if (checked) reviewOffer(); else updateSubmit();
  });
  const consentBox = () => consent.querySelector('input');
  function resetConsent(message) {
    const had = consentToken !== null || consentBox().checked;
    consentToken = null;
    consentBox().checked = false;
    offered.replaceChildren();
    if (had && message) provider.textContent = message;
  }
  async function reviewOffer() {
    provider.textContent = 'Asking this host what the run would read and where it would go…';
    try {
      const response = await fetch('/api/scan-ai-consent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request()), signal: api.signal });
      const offer = await response.json();
      if (offer.status !== 'ready' || typeof offer.token !== 'string') throw new Error(offer.reason ?? 'This host did not offer AI analysis.');
      consentToken = offer.token;
      provider.textContent = offer.providerNote + ' Confirmed for these targets only; change one and you confirm again.';
      offered.replaceChildren(...offer.targets.map(target => node('li', [target.type, target.path ?? target.repo ?? target.url ?? (target.package + '@' + target.version),
        target.ref ? 'ref ' + target.ref : null].filter(Boolean).join(' · '))));
    } catch (error) {
      if (api.signal.aborted) return;
      consentToken = null;
      consentBox().checked = false;
      provider.textContent = error.message;
    }
    updateSubmit();
  }
  fetch('/api/scan-environment', { signal: api.signal }).then(response => response.json()).then(environment => {
    if (environment?.ai?.enabled === false) {
      aiOption.disabled = true;
      provider.textContent = 'AI analysis is switched off on this host. Its operator turns it on with AIH_APPROVED_SCAN_AI=on. Scans run static checks only and send nothing.';
      return;
    }
    const name = environment?.ai?.configuredProvider;
    provider.textContent = name
      ? 'SkillSpector is configured for the ' + name + ' provider. Choosing AI mode lists exactly what would be sent there before you confirm.'
      : 'No AI provider is configured for SkillSpector. AI mode then runs static checks only and Scan reports that AI was not available.';
  }, () => {});
  const kinds = ['skill', 'agent', 'command', 'rule', 'hook', 'mcp'];
  const tools = ['aih-trust-lint', 'skillspector', 'cisco'];
  const selectedKinds = new Set(), selectedTools = new Set();
  const itemKind = node('select');
  itemKind.append(new Option('Discover kinds at this path', ''), ...kinds.map(kind => new Option(kind)));
  const extra = node('div', null, 'ix-stack');
  const settings = node('details');
  settings.append(node('summary', 'Scan source and coverage options'), field('Source type', source), extra);
  const kindGroup = node('fieldset');
  kindGroup.append(node('legend', 'Content kinds · all when empty'),
    ...kinds.map(kind => checkbox(kind, false, checked => checked ? selectedKinds.add(kind) : selectedKinds.delete(kind))));
  const toolGroup = node('fieldset');
  toolGroup.append(node('legend', 'Static analyzers · Scan defaults when empty'),
    ...tools.map(tool => checkbox(tool, false, checked => checked ? selectedTools.add(tool) : selectedTools.delete(tool))));
  settings.append(kindGroup, toolGroup, field('Analysis mode', mode), provider, consent, offered);
  function updateSource() {
    const type = source.value;
    const labels = { git: 'HTTPS repository URL', npm: 'Package name', 'npm-file': 'Local tarball path', remote: 'MCP URL' };
    if (type === 'folder') extra.replaceChildren();
    else if (type === 'items') extra.replaceChildren(field('Absolute item folders, one per line', prepared));
    else if (type === 'targets') extra.replaceChildren(field('Targets that share one output folder', several),
      hint('Scan writes every target into one content-addressed folder. A tree that appears under several targets is stored once.'));
    else extra.replaceChildren(field(labels[type], subject));
    if (type === 'git') extra.append(field('Requested Git ref', ref), field('Source-relative item path', path), field('Item kind', itemKind),
      hint('Use an HTTPS repository on GitHub, GitLab, Bitbucket or Codeberg. Scan fetches it before assessing the files.'));
    if (type === 'npm') extra.append(field('Exact package version', version), hint('Scan fetches this version and checks its tarball integrity.'));
    if (type === 'remote') extra.append(hint('Scan reads the MCP configuration only. The URL is not contacted.'));
    localFolder.hidden = type !== 'folder';
    updateSubmit();
  }
  function updateSubmit() {
    const value = (source.value === 'folder' ? folder : source.value === 'items' ? prepared : source.value === 'targets' ? several : subject).value.trim();
    const needsConsent = mode.value === 'ai' && !consentToken;
    submit.disabled = !value || needsConsent || submit.dataset.running === 'true';
  }
  function request() {
    const type = source.value;
    const value = subject.value.trim();
    const common = { kinds: [...selectedKinds], tools: [...selectedTools], mode: mode.value, aiConsent: consentToken ?? false };
    if (type === 'folder') return { ...common, folder: folder.value.trim() };
    if (type === 'targets') return { ...common, targets: several.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(targetOf) };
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

  function aiFacts(report) {
    if (report.ai?.status === 'available') return 'Available · ' + report.ai.provider + ' (' + report.ai.via + ')';
    if (report.ai?.status === 'not-available') return 'Not available · ' + report.ai.reason + '. Static checks only; nothing was sent to an AI.';
    return report.requestedMode === 'ai' ? 'No AI result was reported' : 'Not requested';
  }

  function show(report, imported) {
    results?.abort();
    results = new AbortController();
    const refused = report.results.filter(item => item.status !== 'assessed');
    const limited = refused.filter(item => item.resourceLimit).length;
    status.textContent = [report.results.length + ' items reported', report.status, report.reason, coverageNote(report),
      refused.length ? refused.length + ' not scanned' + (limited ? ' (' + limited + ' by a resource limit)' : '') : null].filter(Boolean).join(' · ');
    output.replaceChildren(node('h3', 'Scan results'));
    if (imported === 'native') output.append(hint('Reopened from saved Scan bytes. Scan checked the saved summaries and matched the supplied SARIF. Publisher identity is unverified. Nothing was scanned again, so every scan date shown is the original one.'));
    else if (imported) output.append(hint('Imported Workbench export · original Scan artifacts were not verified. Reopened from saved results; nothing was scanned again and scan dates are the original ones.'));
    else output.append(facts([['Mode', report.mode === 'ai' ? 'Static and AI' : 'Static'], ['Origin', report.origin], ['AI', aiFacts(report)],
      ['Acquisition', report.acquisition ? report.acquisition.type + (report.acquisition.fetched ? ' · fetched' : ' · local input') : null],
      ['Targets', report.targets ? report.targets.length + ' sharing one output folder' : null]]));
    for (const rollup of report.rollups ?? (report.rollup ? [{ ...report.rollup }] : [])) {
      const counts = values => Object.entries(values ?? {}).map(([kind, count]) => kind + ' ' + count).join(', ') || 'None';
      output.append(facts([['Target', rollup.target ? 'Target ' + rollup.target + (rollup.status && rollup.status !== 'ok' ? ' · ' + rollup.status : '') : null],
        ['Overall label', rollup.label], ['Overall coverage', rollup.coverage], ['Coverage reason', rollup.reason],
        ['Found by kind', rollup.found ? counts(rollup.found) : null], ['Not selected', rollup.notSelected ? counts(rollup.notSelected) : null],
        ['Remaining files', rollup.remainingFiles]]));
    }
    if (report.output) output.append(outputView(report.output, results.signal));
    for (const item of report.results) {
      const details = node('details');
      const outcome = item.status === 'assessed' ? (item.label ?? item.status)
        : (item.resourceLimit ? 'Refused · resource limit' : item.status === 'cancelled' ? 'Cancelled' : item.status === 'refused' ? 'Refused' : item.status);
      details.append(node('summary', (item.target ? 'Target ' + item.target + ' · ' : '') + item.name + ' · ' + outcome));
      if (item.source) details.append(facts([['Source', item.source.repo ?? item.source.package ?? item.source.url], ['Requested ref', item.source.ref],
        ['Resolved commit', item.source.commit], ['Source path', item.source.item], ['Package version', item.source.version],
        ['Tarball SHA-256', item.source.tarballSha256], ['Content kind', item.kind],
        ['Content key', item.scanKey ?? item.summary?.scanKey]]));
      if (item.status !== 'assessed') details.append(facts([['Outcome', outcome], ['Reason code', item.code], ['Reason', item.reason]]),
        hint(item.resourceLimit ? 'Scan refused this input because it exceeds a published size or count limit. Nothing was assessed, so this is not a clean result.' : 'Scan did not assess this input. Nothing was assessed, so this is not a clean result.'));
      else if (item.coverage || item.reason) details.append(hint(item.reason || item.coverage + ' coverage'));
      if (item.notes?.length) details.append(...item.notes.map(hint));
      if (item.notes?.length && notRunNotice(item.summary?.tools)) details.append(hint(notRunNotice(item.summary.tools)));
      if (item.summary && imported !== true) details.append(...evidenceDetails({ assessment: { summary: item.summary, findings: item.findings,
        ...(item.findingProblems?.length ? { findingsStatus: 'partial', findingProblems: item.findingProblems } : {}) },
        authentication: 'not-verified', ...(imported ? { acquisition: 'supplied' } : {}),
      }, { mapSignal: results.signal }));
      else if (item.findings?.length) details.append(renderEvidenceMap(item.findings, results.signal));
      if (item.summary?.dependencies?.length && report.output?.runId && !imported) {
        details.append(advisoryPanel({ dependencies: item.summary.dependencies, published: item.summary.origin === 'published', signal: results.signal,
          labels: { run: 'Check live advisories' },
          check: async ({ confirmed, includePrivate }) => {
            const response = await fetch('/api/scan-advisories', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: results.signal,
              body: JSON.stringify({ run: report.output.runId, key: item.summary.scanKey.replace(':', '-'), confirmed, includePrivate }) });
            return response.json();
          } }));
      }
      output.append(details);
    }
    const { archive, ...presentation } = report;
    output.append(action('Export scan results', () => downloadJson('repository-scan.json', { ...presentation, format })));
    if (archive) output.append(action('Export original Scan archive', () => downloadJson('repository-scan-originals.json', archive)));
  }

  let runId;
  const cancel = action('Cancel scan', async () => {
    if (!runId) return;
    cancel.disabled = true;
    status.textContent = 'Cancelling · completed results are kept…';
    await fetch('/api/repository-scan-cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run: runId }) }).catch(() => {});
  });
  cancel.hidden = true;
  const submit = action('Scan repository', async () => {
    submit.disabled = true;
    submit.dataset.running = 'true';
    runId = crypto.randomUUID();
    cancel.hidden = false;
    cancel.disabled = false;
    status.textContent = 'Scanning the selected source…';
    try {
      const response = await fetch('/api/repository-scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...request(), runId }),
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
      cancel.hidden = true;
      resetConsent();
      updateSubmit();
    }
  }, true);
  const localFolder = field('Local repository folder', folder);
  source.addEventListener('change', updateSource);
  for (const control of [subject, folder, prepared, several, mode, ref, path, version, itemKind, source]) {
    control.addEventListener('input', () => { resetConsent('The targets changed, so AI analysis needs to be confirmed again.'); updateSubmit(); });
    control.addEventListener('change', () => { resetConsent('The targets changed, so AI analysis needs to be confirmed again.'); updateSubmit(); });
  }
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
    status.textContent = 'Checking saved Scan evidence…';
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
  host.append(section('Scan your repository', localFolder, settings, submit, cancel, picker,
    field('Open a Scan summary with SARIF or a Workbench archive', native), status, output, ...retainedRuns(api.signal)), ...(api.role === 'admin' ? [section(null, orgSelfScan(api))] : []), scanCoverage(api));
}
