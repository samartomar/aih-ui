import { managedMode } from './managed-policy.js';
import { explainChoice } from './policy-decisions.js';
import { renderEvidenceMap } from './evidence-map.js';
import { findingDecisions } from './scan-decisions.js';
import { action, download, facts, field, fileField, hint, input, node, section } from './dom.js';

function evidenceSummary(evidence) {
  const assessment = evidence?.assessment ?? evidence?.value?.assessment;
  return assessment?.summary;
}

export function evidenceDetails(evidence, { mapSignal } = {}) {
  const summary = evidenceSummary(evidence);
  if (!summary) return [hint(evidence?.reason ?? 'No recorded assessment available for this item.')];
  const authentication = typeof evidence.authentication === 'string' ? evidence.authentication : evidence.authentication?.status;
  const signer = evidence.verification?.signer;
  const publisher = typeof signer === 'string' ? signer : signer?.identity ?? signer?.subject;
  const coverage = typeof summary.coverage === 'string' ? summary.coverage : summary.completion;
  const verification = evidence.verification;
  const signature = verification?.verified === true ? 'Verified'
    : verification?.status === 'unavailable' ? 'Unavailable'
    : verification?.status && verification.status !== 'ok' ? 'Could not verify' : null;
  const authenticationLabel = signature === 'Verified'
    ? (verification.withdrawn ? 'Withdrawn by publisher' : signer?.trusted === true ? 'Trusted publisher' : 'Publisher not trusted')
    : (authentication === 'not-verified' ? 'Not verified' : authentication);
  const output = [facts([
    ['Scan key', summary.scanKey],
    ['Scan label', summary.label ?? summary.verdict],
    ['Risk score', Number.isFinite(summary.score) ? summary.score : null],
    ['Coverage', { partial: 'Partial', complete: 'Complete' }[coverage] ?? coverage],
    ['Coverage reason', summary.reason],
    ['Signature', signature],
    ['Artifact authentication', authenticationLabel],
    ['Publisher', publisher],
    ['Verification details', evidence.verification?.reason],
    ['Signing times', verification?.signedAt?.join(', ')],
    ['Withdrawal checks', verification?.withdrawals?.map(row => [row.status, row.reason, row.throughRevision].filter(Boolean).join(' · ')).join(', ') || null],
    ['Source match', evidence.applicability?.reason],
    ['Scan date', summary.scannedAt ?? summary.createdAt],
    ['Evidence acquisition', evidence.acquisition === 'supplied' ? 'Saved assessment' : null],
    ['Summary SHA-256', evidence.sha256],
    ['Scanner', summary.scanner ?? summary.producer?.name],
    ['Routing', summary.routing],
    ['Scoring', summary.scoring],
    ['Revision', summary.revision],
  ])];
  const reports = summary.tools ?? summary.providers ?? [];
  if (reports.length) {
    const table = node('table', null, 'ix-evidence-table');
    const heading = node('thead');
    const head = node('tr');
    for (const title of ['Detector and mode', 'Outcome', 'Recorded counts']) {
      const header = node('th', title);
      header.scope = 'col';
      head.append(header);
    }
    heading.append(head);
    const rows = node('tbody');
    for (const report of reports) {
      const tr = node('tr');
      const counts = Object.entries(report.counts ?? {}).map(([severity, count]) => count + ' ' + severity);
      const detector = node('th', report.tool ?? report.detectorId);
      detector.scope = 'row';
      const mode = { static: 'Static', ai: 'AI' }[report.mode] ?? report.mode;
      const producer = [mode, report.version, report.ai?.provider, report.ai?.via, report.ai?.model,
        report.ai?.client?.name, report.ai?.client?.version, report.ai?.effort].filter(Boolean);
      if (producer.length) detector.append(node('small', producer.join(' · ')));
      tr.append(detector, node('td', report.result ?? report.outcome), node('td', counts.join(', ') || 'No counts supplied'));
      rows.append(tr);
    }
    table.append(heading, rows);
    output.push(table);
  }
  const assessment = evidence.assessment ?? evidence.value?.assessment;
  const findings = assessment?.findings;
  if (assessment?.findingsStatus === 'partial') {
    output.push(hint(['Some recorded SARIF findings could not be read.', ...(assessment.findingProblems ?? [])].join(' ')));
  }
  if (assessment?.findingsStatus === 'read' && !findings?.length) output.push(hint('No findings in the matching SARIF files.'));
  if (assessment?.findingsStatus === 'unavailable') output.push(hint('No readable findings file was supplied.'));
  if (Array.isArray(findings) && findings.length) {
    if (mapSignal) output.unshift(renderEvidenceMap(findings, mapSignal));
    const list = node('ul', null, 'ix-evidence-files');
    for (const finding of findings) {
      const location = [finding.path ?? finding.file, finding.line ?? finding.startLine].filter(Boolean).join(':');
      const details = node('details');
      const heading = [finding.severity, finding.ruleId ?? finding.rule ?? finding.title, location].filter(Boolean).join(' · ');
      details.append(node('summary', heading || 'Recorded finding'));
      details.append(facts([['Detector', finding.tool], ['Code', finding.code], ['Confidence', finding.confidence],
        ['Scope', finding.part], ['File SHA-256', finding.fileSha256]]));
      if (finding.message ?? finding.text) details.append(hint(finding.message ?? finding.text));
      const item = node('li');
      item.append(details);
      list.append(item);
    }
    output.push(node('h4', 'Recorded findings'), list);
  }
  if (summary.files?.length) {
    const details = node('details');
    const list = node('ul', null, 'ix-evidence-files');
    const exclusions = new Map((summary.notAnalysed ?? []).map(entry => [entry.path, entry.reason ?? 'not analysed']));
    for (const file of summary.files) list.append(node('li', [file.path, file.mode, file.sha256, exclusions.get(file.path)].filter(Boolean).join(' · ')));
    details.append(node('summary', 'Files in the recorded scope'), list,
      hint('Generated files, fetched dependencies, and runtime effects outside these listed files require their own evidence.'));
    output.push(details);
  }
  if (summary.dependencies?.length) {
    const list = node('ul');
    for (const dependency of summary.dependencies) {
      list.append(node('li', [dependency.ecosystem, dependency.name, dependency.version ?? 'Version unavailable', dependency.file].filter(Boolean).join(' · ')));
    }
    output.push(node('h4', 'Declared dependencies'), list, hint('Live advisories have not been checked. Reading saved evidence keeps these dependencies local.'));
  }
  return output;
}

function evidenceActions(evidence, item, revision, signal) {
  const status = hint('');
  status.setAttribute('role', 'status');
  async function run(action) {
    const response = await fetch('/api/approved-evidence-action', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ item: item.id, ...(revision ? { revision: Number(revision) } : {}),
        action: { ...action, sha256: evidence.sha256 } }),
    });
    const result = await response.json();
    if (!response.ok || result.status !== 'ok') throw new Error(result.reason ?? 'Scan could not complete this action.');
    return result;
  }
  const folder = input('', () => {});
  const match = node('div', null, 'ix-stack');
  async function showMatch(source) {
    const result = await run({ kind: 'match', ...source });
    if (signal.aborted) return;
    status.textContent = result.matches ? 'Content matches this Scan assessment.' : 'Content differs from this Scan assessment.';
    match.replaceChildren(facts([
      ['Scan key', result.scanKey], ['Signer', result.signer?.identity ?? 'None established'],
      ...Object.entries(result.differences ?? {}).map(([kind, paths]) => [
        ({ missing: 'Missing files', extra: 'Extra files', changed: 'Changed bytes', modeChanged: 'Changed modes' }[kind] ?? kind), paths.join(', ') || 'None',
      ]),
    ]));
  }
  const fail = message => { if (!signal.aborted) status.textContent = message; };
  const details = node('details', null, 'ix-stack');
  const local = action('Check local folder', () => showMatch({ folder: folder.value.trim() }).catch(error => fail(error.message)));
  const manifest = fileField('Match a file inventory', '.json,application/json', async file => {
    if (file.size > 44 * 1024) throw new Error('Choose a file inventory up to 44 KB.');
    const files = JSON.parse(await file.text());
    if (!Array.isArray(files)) throw new Error('Choose a JSON array of file records.');
    await showMatch({ files });
  }, fail);
  details.append(node('summary', 'Check applicability to local content'), field('Absolute folder path', folder), local,
    hint('A file inventory uses JSON records with path, Git mode, and base64 bytes.'), manifest, status, match);
  const controls = [details];
  if (evidence.liveAdvisoriesAvailable) {
    const advisoryStatus = hint('');
    advisoryStatus.setAttribute('role', 'status');
    const list = node('ul');
    const advisory = action('Check live OSV advisories', async () => {
      advisory.disabled = true;
      try {
        const result = await run({ kind: 'advisories', confirmed: true });
        if (signal.aborted) return;
        advisoryStatus.textContent = 'Live dependency check · ' + result.checkedAt;
        list.replaceChildren();
        for (const dependency of result.results) {
          const row = node('li', [dependency.name, dependency.version, dependency.state, dependency.reason].filter(Boolean).join(' · '));
          for (const item of dependency.advisories ?? []) row.append(hint([item.id, item.severity, item.summary, item.fixedIn ? 'Fixed in ' + item.fixedIn : null].filter(Boolean).join(' · ')));
          list.append(row);
        }
      } catch (error) { if (!signal.aborted) advisoryStatus.textContent = error.message; }
      finally { advisory.disabled = false; }
    });
    controls.push(section('Live dependency advisories',
      hint('An explicit check sends published dependency names, ecosystems, and exact versions to OSV. The saved assessment and its score stay unchanged.'),
      advisory, advisoryStatus, list));
  }
  return controls;
}

export function renderScan(host, api) {
  if (!api.data.repositoryScanAvailable) {
    host.append(section('Repository Scan', hint(api.data.gaps.selfScan ?? 'Repository scanning is unavailable.')));
  }
  const output = section('Scan evidence');
  const select = node('select');
  const options = new Map(api.data.items.map(item => [item.id, item]));
  select.append(new Option('Choose a Catalog item', ''));
  for (const item of options.values()) select.append(new Option(item.title + ' · ' + item.frameworkName, item.id));
  const summary = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  let pending = 0;
  let map;
  let displayed = false;
  api.signal.addEventListener('abort', () => map?.abort(), { once: true });
  async function inspectEvidence(revision) {
    const attempt = ++pending;
    const item = options.get(select.value);
    if (!item) return;
    inspect.disabled = true;
    try {
      const endpoint = '/api/approved-evidence?' + new URLSearchParams({ item: item.id, ...(revision ? { revision } : {}) });
      const { evidence, source } = revision
        ? { evidence: await fetch(endpoint, { signal: api.signal }).then(response => response.json()) }
        : await api.data.inspectItem(item);
      if (attempt !== pending || api.signal.aborted) return;
      if (!evidenceSummary(evidence)) {
        status.textContent = (displayed ? 'Previous evidence retained. ' : '') + (evidence?.reason ?? 'No recorded assessment available for this item.');
        return;
      }
      map?.abort();
      map = new AbortController();
      displayed = true;
      status.textContent = 'Showing saved evidence for ' + item.title + '.';
      summary.replaceChildren(node('h4', item.title), ...evidenceDetails(evidence, { mapSignal: map.signal }));
      if (source?.status === 'read' && typeof source.text === 'string') {
        const details = node('details');
        details.append(node('summary', 'Published source'), node('pre', source.text));
        summary.append(details);
      }
      if (evidence.revisions?.length) {
        const history = node('select');
        history.append(new Option('Current saved assessment', ''));
        for (const entry of evidence.revisions) {
          const baseline = evidence.baseline;
          const isBaseline = baseline?.status === 'available' && entry.sha256 === baseline.sha256;
          const label = ['Revision ' + entry.revision, isBaseline ? 'Catalog release baseline' : null,
            entry.scannedAt, entry.status !== 'read' ? entry.status : null].filter(Boolean).join(' · ');
          history.append(new Option(label, entry.revision));
        }
        history.value = revision ?? '';
        history.addEventListener('change', () => inspectEvidence(history.value));
        summary.prepend(field('Saved Scan revision', history));
      }
      if (evidence.baseline) {
        const { status, revision, sha256, reason } = evidence.baseline;
        summary.append(status === 'available' ? facts([['Catalog release baseline', 'Revision ' + revision], ['Baseline SHA-256', sha256]]) :
          hint(reason ?? 'A Catalog release baseline identity was not supplied for this assessment.'));
      }
      if (evidence.originals?.length) {
        const originals = node('details');
        originals.append(node('summary', 'Download original evidence'));
        for (const original of evidence.originals) {
          const name = original.file.split('/').at(-1);
          const label = name === 'summary.json' ? 'Download original summary' : name === 'summary.sigstore' ? 'Download signature bundle' : 'Download ' + name;
          originals.append(action(label, async () => {
            try {
              const url = endpoint + '&' + new URLSearchParams({ file: original.file, sha256: evidence.sha256, fileSha256: original.sha256 });
              const response = await fetch(url, { signal: api.signal });
              if (!response.ok) throw new Error((await response.json()).reason);
              const bytes = await response.arrayBuffer();
              if (!api.signal.aborted) download(name, bytes, 'application/octet-stream');
            } catch (error) {
              if (!api.signal.aborted) status.textContent = error.message;
            }
          }));
        }
        summary.append(originals);
      }
      if (evidence.sha256) summary.append(...evidenceActions(evidence, item, revision, map.signal));
      const decisions = findingDecisions(item, evidence, api);
      if (decisions) summary.append(decisions);
      if (api.role !== 'individual' && managedMode()) summary.append(explainChoice(api, item));
    } catch (error) {
      if (attempt === pending && !api.signal.aborted) status.textContent = error.message;
    } finally {
      if (attempt === pending) inspect.disabled = !select.value;
    }
  }
  const inspect = action('Read Scan evidence', () => inspectEvidence(), true);
  select.addEventListener('change', () => {
    pending++;
    map?.abort();
    displayed = false;
    inspect.disabled = !select.value;
    status.textContent = '';
    summary.replaceChildren();
  });
  inspect.disabled = true;
  output.append(field('Evidence subject', select), inspect, status, summary);
  if (!options.size) output.append(hint(api.data.gaps.catalog ?? 'No evidence subjects are available.'));
  host.append(output);
  const pinned = location.hash.split('/')[3];
  if (pinned) {
    try {
      const id = decodeURIComponent(pinned);
      if (options.has(id)) { select.value = id; void inspectEvidence(); }
    } catch { /* An invalid link cannot select a subject. */ }
  }
}
