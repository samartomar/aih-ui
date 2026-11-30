import { action, checkbox, facts, field, hint, input, node, section } from './dom.js';

const groups = [
  ['item', 'Items', 'Each item’s own scan key.'],
  ['edition', 'Editions', 'Each client edition an upstream publishes for an item.'],
  ['bundle', 'Bundles', 'Each runtime bundle the items read.'],
  ['plugin', 'Plugins', 'Each upstream plugin and its folder.'],
];

function keysFrom(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const value = JSON.parse(trimmed);
    if (!Array.isArray(value)) throw new Error('Supply a JSON array of scan keys.');
    return value.map(String);
  }
  return trimmed.split(/[\s,]+/).filter(Boolean);
}

/** Which exact keys of one Catalog framework have no scan among the keys supplied. */
export function scanCoverage(api) {
  const frameworks = api.data.frameworks ?? [];
  const framework = node('select');
  const fill = list => { const chosen = framework.value; framework.replaceChildren(new Option('Choose a Catalog framework', ''), ...list.map(entry => new Option(entry.name, entry.id))); framework.value = chosen; };
  fill(frameworks);
  fetch('/api/scan-environment', { signal: api.signal }).then(response => response.json()).then(environment => {
    if (environment?.frameworks?.length) fill(environment.frameworks);
  }, () => {});
  const supplied = input('', () => {}, true);
  supplied.placeholder = 'git-sha1:…, one per line';
  let retained = false, saved = false;
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const run = action('Find missing Scan coverage', async () => {
    if (!framework.value) { status.textContent = 'Choose a Catalog framework first.'; return; }
    run.disabled = true;
    status.textContent = 'Asking Catalog which keys have no scan…';
    try {
      const response = await fetch('/api/scan-coverage', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: api.signal,
        body: JSON.stringify({ framework: framework.value, scannedKeys: keysFrom(supplied.value), retained, saved }) });
      const result = await response.json();
      if (api.signal.aborted) return;
      if (!response.ok || result.status !== 'ok') throw new Error(result.reason ?? 'Coverage could not be checked.');
      status.textContent = 'Checked ' + result.framework.name + ' against ' + result.supplied + ' supplied scan key' + (result.supplied === 1 ? '' : 's') + '.';
      output.replaceChildren(facts([['Supplied keys', String(result.supplied)], ['Keys outside this framework', String(result.unknownToFramework)]]),
        ...groups.map(([id, title, note]) => {
          const group = result.denominators[id];
          const block = node('details');
          block.dataset.coverage = id;
          block.open = true;
          block.append(node('summary', title + ' · ' + group.scanned + ' of ' + group.total + ' scanned · ' + (group.total - group.scanned) + ' missing'), hint(note));
          const list = node('ul', null, 'ix-evidence-files');
          for (const row of group.missing) list.append(node('li', row.labels.join(', ') + ' · ' + row.key));
          if (!group.missing.length) list.append(node('li', group.total ? 'Every key in this group has a supplied scan.' : 'This framework records no keys in this group.'));
          if (group.truncated) list.append(node('li', 'More missing keys are not listed.'));
          block.append(list);
          return block;
        }));
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message || 'Supply scan keys as lines or a JSON array.';
    } finally { run.disabled = false; }
  });
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Find missing Scan coverage'),
    hint('Supply the scan keys you have. Catalog lists the exact item, edition, bundle and plugin keys among them that have no scan; each group is counted on its own.'),
    field('Catalog framework', framework), field('Scanned keys you have', supplied),
    checkbox('Add keys from Scan output kept by this Workbench', false, value => { retained = value; }),
    checkbox('Add keys from the saved published assessments', false, value => { saved = value; }),
    run, status, output);
  return section(null, panel);
}
