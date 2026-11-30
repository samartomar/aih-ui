import { facts, hint, node } from './dom.js';

export function planResult(client, result) {
  const operations = result.plan ?? [];
  const state = { ok: 'Ready for local review', incomplete: 'Needs input' }[result.status] ?? 'Unavailable';
  const box = node('details', null, 'ix-tool-card');
  box.open = true;
  box.append(node('summary', client.name + ' · ' + state + ' · ' + operations.length + ' proposed changes'));
  if (result.reason) box.append(hint(result.reason));
  for (const note of [ ...(result.missing ?? []), ...(result.unavailable ?? []), ...(result.messages ?? []),
    ...(result.clashes ?? []), ...(result.problems ?? []), ...(result.warnings ?? []) ]) {
    box.append(hint([note.item ?? note.path, note.detail ?? note.message ?? note.reason ?? note.code].filter(Boolean).join(' · ')));
  }
  if (result.source || result.recipe || result.profiles?.length) {
    box.append(facts([
      ['Catalog source', result.source?.repository],
      ['Data revision', result.source?.commit ?? result.data?.commit],
      ['Recipe', typeof result.recipe === 'string' ? result.recipe : result.recipe?.id],
      ['Client profile version', result.profiles?.map(profile => profile.version).join(', ')],
    ]));
  }
  if (operations.length) {
    const list = node('ol');
    for (const operation of operations) {
      const label = { acquire: 'Prepare tool', write: 'Write file', merge: 'Update configuration',
        'tool-command': 'Set tool option', 'upstream-installer': 'Run upstream installer', 'upstream-setup': 'Run pinned upstream setup' }[operation.op] ?? operation.op;
      const location = operation.path ?? operation.file ?? operation.into;
      const summary = node('summary', [label, operation.root, typeof location === 'string' ? location : operation.aiSetup ?? operation.item]
        .filter(Boolean).join(' · '));
      const details = node('details');
      details.append(summary, node('pre', JSON.stringify(operation, null, 2)));
      const row = node('li');
      row.append(details);
      list.append(row);
    }
    box.append(list);
  }
  return box;
}
