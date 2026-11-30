import { renderEvidenceMap } from './evidence-map.js';
import { action, downloadJson, facts, field, hint, input, node, section } from './dom.js';
import { evidenceDetails } from './scan.js';
import { outputView } from './scan-output.js';

const post = async (route, body, signal) => {
  const response = await fetch('/api/org-self-scan/' + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.reason ?? 'The organization repository could not be read.');
  return result;
};

const outcomeOf = row => row.outcome ?? (row.matched ? 'exact' : 'differs');
const outcomeLabel = { exact: 'Exact', partial: 'Partial', differs: 'Differs' };

function matchRows(matches) {
  const list = node('ul', null, 'ix-evidence-files');
  for (const row of matches) {
    const outcome = outcomeOf(row);
    list.append(node('li', [row.scanKey, outcomeLabel[outcome] + ' · ' + (outcome === 'exact' ? row.folder + ' · lists every file of the folder' : row.reason), row.label].filter(Boolean).join(' · ')));
  }
  return list;
}

/** One sentence for the state of a returned result. */
const stateSentence = state => ({
  matched: 'The result matches the pinned revision.',
  partial: 'Every file the result lists is in the pinned revision with the same bytes, but it does not list every file of its folder.',
  differs: 'The result differs from the pinned revision.',
}[state] ?? 'The result could not be compared with the pinned revision.');

/** Admin setup: pick the organization's authorized repository and a revision, then scan it here or hand off the exact command. */
export function orgSelfScan(api) {
  const panel = node('details', null, 'ix-evidence-fold');
  panel.dataset.orgSelfScan = 'true';
  const status = hint('');
  status.setAttribute('role', 'status');
  const identity = node('div', null, 'ix-stack');
  const revision = input('', () => {});
  const scope = input('', () => {});
  const pinned = node('div', null, 'ix-stack');
  const task = node('div', null, 'ix-stack');
  const history = node('div', null, 'ix-stack');
  const body = () => ({ ref: revision.value.trim() || undefined, path: scope.value.trim() || undefined });
  let controls = [];
  let results;
  const guard = async run => {
    controls.forEach(control => { control.disabled = true; });
    try { await run(); } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { controls.forEach(control => { control.disabled = false; }); }
  };

  const select = action('Pin this revision', () => guard(async () => {
    status.textContent = 'Reading the revision through your signed-in account…';
    const result = await post('select', body(), api.signal);
    if (api.signal.aborted) return;
    status.textContent = '';
    pinned.replaceChildren(facts([['Repository', result.repository], ['Revision', result.ref], ['Pinned commit', result.commitSha], ['Root tree', result.rootTreeSha],
      ['Scoped tree', result.treeSha], ['Scope', result.path], ['Files', String(result.files)], ['Entries Scan cannot read here', String(result.unsupported)],
      ['Read through', result.signedInAs]]));
  }));

  function showTask(value, run) {
    results?.abort();
    results = new AbortController();
    task.replaceChildren(node('h4', 'Self-scan task'), facts([['Task', value.id], ['Repository', value.repository], ['Pinned commit', value.commitSha],
      ['Scoped tree', value.treeSha], ['Scope', value.path || '.'], ['Route', value.mode === 'here' ? 'Scanned here' : 'Command handed off'], ['State', value.status],
      ['Reason', value.reason]]));
    if (value.command) {
      const pre = node('pre', value.command.join('\n'));
      pre.dataset.handoff = 'true';
      task.append(node('h4', 'Command to run where the scanner is installed'), pre,
        hint('It pins ' + value.repository + ' at ' + value.commitSha + ' (scoped tree ' + value.treeSha + '). Scan reads the checkout as data and runs nothing in it. Bring the output folder back to this task.'),
        action('Export handoff', () => downloadJson('self-scan-handoff.json', { format: 'aih-workbench-org-self-scan-handoff/1', task: value.id, expected: value.expected, command: value.command })));
      const folder = input('', () => {});
      const back = action('Return the result to this task', () => guard(async () => {
        status.textContent = 'Reading the Scan output and comparing it with the pinned revision…';
        const result = await post('import', { task: value.id, folder: folder.value.trim() }, api.signal);
        if (api.signal.aborted) return;
        status.textContent = stateSentence(result.import.status);
        showTask(result.task);
        showReturned(result);
      }));
      controls.push(back);
      task.append(field('Scan output folder (absolute path on this machine)', folder), back);
    }
    if (run) task.append(outputView(run.output ?? { runId: '', directory: '', keys: [] }, results.signal));
    if (value.matches?.length) task.append(node('h4', 'Binding to the repository revision'), matchRows(value.matches),
      hint('Exact: the summary lists exactly the files of one folder, each in this repository at the pinned commit with the same SHA-256 and mode. Partial: every file it lists matches, but it lists only some of the folder’s files (Scan’s summary of a whole repository lists only the files outside the item folders), so it says nothing about the rest. Differs: a listed file is missing here or its bytes or mode differ. Only exact results set the task to matched.'));
  }

  function showReturned(result) {
    const block = node('div', null, 'ix-stack');
    block.append(hint(result.authentication));
    for (const [index, item] of result.results.entries()) {
      const match = result.import.matches.find(row => row.scanKey === item.summary?.scanKey);
      const details = node('details');
      const outcome = match ? outcomeOf(match) : 'differs';
      details.append(node('summary', (outcome === 'exact' ? 'Matched · ' : outcome === 'partial' ? 'Partly covers its folder · ' : 'Differs · ') + item.name + ' · ' + (item.label ?? item.status)));
      if (outcome === 'partial') details.append(hint(match.reason));
      if (outcome !== 'differs') details.append(...evidenceDetails({ assessment: { summary: item.summary, findings: item.findings,
        ...(item.findingProblems?.length ? { findingsStatus: 'partial', findingProblems: item.findingProblems } : {}) }, authentication: 'not-verified', acquisition: 'supplied' },
      { mapSignal: results.signal }));
      else details.append(hint(match?.reason ?? 'This result is not bound to the pinned revision, so its findings are not opened for it.'));
      block.append(details);
      void index;
    }
    task.append(node('h4', 'Returned result'), block);
  }

  const start = mode => () => guard(async () => {
    status.textContent = mode === 'here' ? 'Reading the revision and scanning it here…' : 'Preparing the command…';
    const result = await post('start', { ...body(), mode }, api.signal);
    if (api.signal.aborted) return;
    status.textContent = result.task.status === 'refused' ? result.task.reason : '';
    showTask(result.task, result.run);
    loadHistory();
  });
  const here = action('Scan here', start('here'), true);
  const handoff = action('Hand off the scan command', start('handoff'));
  controls = [select, here, handoff];

  async function loadHistory() {
    try {
      const response = await fetch('/api/org-self-scan/tasks', { signal: api.signal });
      const result = await response.json();
      if (api.signal.aborted || !response.ok) return;
      history.replaceChildren(...(result.tasks.length ? [node('h4', 'Earlier self-scan tasks')] : []), ...result.tasks.map(entry => {
        const row = node('details');
        row.append(node('summary', [entry.createdAt, entry.mode === 'here' ? 'scanned here' : 'handoff', entry.status].join(' · ')));
        row.append(action('Open this task', () => { showTask(entry); panel.open = true; }));
        return row;
      }));
    } catch { /* The list is a convenience. */ }
  }

  panel.append(node('summary', 'Scan your organization’s repository'), status, identity, pinned, task, history);
  fetch('/api/org-self-scan/config', { signal: api.signal }).then(response => response.json()).then(config => {
    if (api.signal.aborted) return;
    if (config.status !== 'ready') {
      identity.replaceChildren(hint(config.reason ?? 'No organization repository is configured for this Workbench.'));
      return;
    }
    if (!config.administrator) { identity.replaceChildren(hint('Only an organization administrator can start a self-scan.')); return; }
    revision.value = config.baseBranch;
    identity.replaceChildren(facts([['Authorized repository', config.repository], ['Signed in as', config.identity.login], ['Base branch', config.baseBranch]]),
      field('Branch or full commit', revision), field('Folder scope (optional)', scope),
      hint('Scan reads the revision’s files through your signed-in account. Nothing is written to the repository.'), select, here, handoff);
    loadHistory();
  }, () => {});
  void renderEvidenceMap;
  void section;
  return panel;
}
