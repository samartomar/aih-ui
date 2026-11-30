import { action, download, facts, hint, node, section } from './dom.js';

const url = (run, key, file, sha256) => '/api/scan-output-file?' + new URLSearchParams({ run, key, file, sha256 });

async function save(address, name, signal, status) {
  try {
    const response = await fetch(address, { signal });
    if (!response.ok) throw new Error((await response.json()).reason ?? 'The retained file is unavailable.');
    const bytes = await response.arrayBuffer();
    if (!signal.aborted) download(name, bytes, 'application/octet-stream');
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  }
}

/** One retained Scan output folder: each key's summary and its SHA-256 named SARIF files, and the separate mapping. */
export function outputView(output, signal) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const view = section('Retained Scan output');
  view.dataset.run = output.runId;
  view.append(facts([['Output folder', output.directory], ['Run', output.runId],
    ['Content-addressed keys', String(output.keys.length)],
    ['Result-to-source mapping', output.mapping ? output.mapping.file + ' · SHA-256 ' + output.mapping.sha256 : 'Not recorded']]));
  const keys = node('ul', null, 'ix-evidence-files');
  for (const entry of output.keys) {
    const item = node('li');
    const details = node('details');
    details.append(node('summary', entry.key + (entry.label ? ' · ' + entry.label : '')));
    const files = node('ul');
    const add = (relative, record, label) => {
      const row = node('li', relative + ' · SHA-256 ' + record.sha256);
      row.append(action(label, () => save(url(output.runId, entry.folder, record.file, record.sha256), record.file.split('/').at(-1), signal, status)));
      files.append(row);
    };
    add(entry.folder + '/summary.json', entry.summary, 'Download summary.json');
    for (const sarif of entry.sarif) add(entry.folder + '/' + sarif.file, sarif, 'Download ' + sarif.file.split('/').at(-1));
    if (entry.bundle) add(entry.folder + '/summary.sigstore', entry.bundle, 'Download summary.sigstore');
    details.append(files);
    item.append(details);
    keys.append(item);
  }
  view.append(keys);
  for (const problem of output.problems ?? []) view.append(hint(problem.folder + ' · ' + problem.reason + ' It is not presented as a result.'));
  if (output.mapping) {
    view.append(action('Export result-to-source mapping', () => save('/api/scan-output-file?' + new URLSearchParams({
      run: output.runId, mapping: '1', sha256: output.mapping.sha256 }), output.mapping.file, signal, status)),
    hint(output.sourcesRecorded === false
      ? 'This run was cancelled, so Scan did not report which source each kept result came from. The mapping lists the kept keys only.'
      : 'The mapping is unsigned and is kept beside the content-addressed folders, not inside them.'));
  }
  view.append(status);
  return view;
}

/** Earlier retained runs, read again from the Workbench's own output folder. */
export function retainedRuns(signal) {
  const list = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const show = action('Show retained Scan output', async () => {
    status.textContent = 'Reading the retained output…';
    try {
      const response = await fetch('/api/scan-output', { signal });
      const result = await response.json();
      if (signal.aborted) return;
      if (!response.ok || result.status !== 'read') throw new Error(result.reason ?? 'This Workbench keeps no durable Scan output.');
      status.textContent = result.runs.length + ' retained run' + (result.runs.length === 1 ? '' : 's') + '.';
      list.replaceChildren(...result.runs.map(run => {
        const holder = node('details');
        holder.append(node('summary', [run.createdAt, run.outcome, run.keys.length + ' key' + (run.keys.length === 1 ? '' : 's')].filter(Boolean).join(' · ')),
          outputView({ ...run, sourcesRecorded: run.outcome !== 'cancelled' }, signal));
        return holder;
      }));
    } catch (error) { if (!signal.aborted) status.textContent = error.message; }
  });
  return [show, status, list];
}
