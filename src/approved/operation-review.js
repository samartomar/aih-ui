import { facts, hint, node, section } from './dom.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const fold = (title, ...children) => {
  const details = node('details');
  details.append(node('summary', title), ...children);
  return details;
};
const line = command => command?.argv?.join(' ');

/** Catalog's blocking problems and its warnings, kept apart. */
export function planFindings(plan) {
  if (!plan) return [];
  const blocking = [
    ...(plan.missing ?? []).map(row => [row.item ?? row.framework, row.reason, row.dependency].filter(Boolean).join(' · ')),
    ...(plan.references ?? []).filter(row => row.kind === 'path').map(row => row.item + ' · file outside its bundle · ' + row.path),
    ...(plan.clashes ?? []).map(row => ['Clash', row.path, row.key, row.reason, row.builtIn, row.items?.join(' and ')].filter(Boolean).join(' · ')),
    ...(plan.unavailable ?? []).map(row => [row.item, row.reason, row.detail].filter(Boolean).join(' · ')),
    ...(plan.problems ?? []).map(row => row.message),
  ];
  const warnings = [
    ...(plan.references ?? []).filter(row => row.kind === 'name').map(row =>
      row.item + ' · namespaced name ' + row.name + (row.means ? ' · most likely ' + row.means : '')),
    ...(plan.warnings ?? []).map(row => [row.code, row.items?.join(', ')].filter(Boolean).join(' · ')),
  ];
  const duplicates = (plan.duplicates ?? []).map(row => ['Duplicate ' + row.by, row.name, row.items.join(' and ')].filter(Boolean).join(' · '));
  return [...(blocking.length ? [node('h4', 'Blocking'), list(blocking)] : []),
    ...(warnings.length ? [node('h4', 'Warnings'), list(warnings)] : []),
    ...(duplicates.length ? [node('h4', 'Duplicates across frameworks'), list(duplicates)] : [])];
}

/** Every planned step with its client, scope and exact source bytes. */
export function operationList(operations) {
  return fold('Planned steps, sources and clients · ' + operations.length, list(operations.map(entry => [
    { fetch: 'Fetch', write: 'Write', link: 'Link', merge: 'Merge' }[entry.op] ?? entry.op, entry.format, entry.root, entry.path, entry.key,
    entry.to && 'links to ' + entry.to, entry.notice && 'notice', entry.render && 'rendered by ' + entry.render,
    entry.clis?.length && (entry.clis.length > 1 ? 'shared by ' : 'for ') + entry.clis.join(', '),
    entry.items?.length && entry.items.join(', '),
    entry.source && [entry.source.path, 'sha256 ' + entry.source.sha256, entry.source.repository, entry.source.commit].filter(Boolean).join(' '),
  ].filter(Boolean).join(' · '))));
}

/** What a review changes beyond file names: settings, hooks, programs, links and what cannot be promised. */
export function reviewEffects(result) {
  const { review, entries } = result;
  const output = [];
  if (result.planSource) {
    output.push(facts(result.planSource.kind === 'local'
      ? [['Own content folder', result.planSource.path], ['Source SHA-256', result.planSource.fingerprint], ['Catalog data', 'None · own content']]
      : [['Catalog data', result.planSource.repository], ['Catalog data revision', result.planSource.commit ?? 'None · not checked against a Git commit']]));
  }
  if (result.recipe) output.push(facts([['Recipe', result.recipe.id], ['Recipe SHA-256', result.recipe.sha256], ['Recipe origin', review?.originNote]]));
  if (result.groupNote) output.push(hint(result.groupNote));
  for (const group of result.groups ?? []) {
    const left = group.leftOut;
    output.push(section('Named change group · ' + group.id, facts([
      ['Files listed for', group.clients?.join(', ')],
      ['Members in this review', group.members.map(row => row.name + (row.installed ? ' · installed' : '')).join(', ') || 'None'],
      ['Left out', left.map(row => row.name + (row.installed ? ' · installed' : ' · not installed')).join(', ') || 'None'],
    ]), ...(left.length ? [list(left.map(row => {
      const step = review?.steps?.find(value => value.managementId === row.managementId);
      return row.name + ' · ' + (step ? [step.sentence, step.effect].filter(Boolean).join(' · ')
        : row.installed ? 'no change was prepared' : row.onDisk ? 'Core does not manage this file. It stays as it is.' : 'stays absent');
    }))] : [])));
  }
  if (result.entryFile) output.push(facts([['Client entry file', result.entryFile], ['Owned content', 'One marked block']]));
  if (result.operations?.length) output.push(operationList(result.operations));
  const steps = review?.steps ?? [];
  const settings = steps.filter(step => step.op === 'merge' || step.format);
  if (settings.length) output.push(node('h4', 'Settings'), list(settings.map(step =>
    [step.path, step.key, step.effect, step.clis?.join(', ')].filter(Boolean).join(' · '))));
  const runs = steps.filter(step => step.executableConfiguration);
  if (runs.length) output.push(node('h4', 'Hooks and programs this configures'), list(runs.map(step => {
    const value = step.executableConfiguration;
    return [step.path, value.kind, value.launches?.map(entry => [entry.command, ...(entry.args ?? [])].join(' ')).join('; '),
      value.plugins?.join(', '), value.connects?.join(', ')].filter(Boolean).join(' · ');
  })));
  const links = steps.filter(step => step.linkType);
  if (links.length) output.push(node('h4', 'Links and copies'), list(links.map(step => [step.path, step.linkType, step.to].filter(Boolean).join(' · '))));
  for (const step of steps.filter(value => value.op === 'plugin')) {
    output.push(section('Native plugin · ' + step.plugin, facts([
      ['Commands', step.commands?.map(line).join('; ')],
      ['Native verification', step.presenceCheck === 'none' ? 'None published. The plugin stays unverified after the commands finish.' : line(step.presenceCheck)],
      ['Removal', step.undo?.map(argv => argv.join(' ')).join('; ') ?? 'No removal command is published.'],
      ['Limits', step.cantPromise], ['Pinned commit', step.commit]]), fold('Contained members', list(step.contains ?? []))));
  }
  for (const step of steps.filter(value => value.op === 'upstream-setup')) {
    const { program = {}, program: { clone } = {} } = step;
    output.push(section('Upstream setup at one exact revision · ' + step.framework, facts([
      ['Would clone', clone && clone.repository + ' @ ' + clone.commit], ['Would run', program.argv?.join(' ')], ['Runs in', program.cwd],
      ['Program', program.executable && program.executable + ' · sha256 ' + program.executableSha256],
      ['Git', clone?.git && clone.git + ' · sha256 ' + clone.gitSha256], ['Needs', program.needs?.join(', ')],
      ['Core manages', clone ? 'Its clone ' + clone.into + ', recorded as ' + step.managementId : 'Nothing'],
      ['Core can verify', clone ? 'That the clone is at ' + clone.commit + '. ' + (program.readback ? 'It also reads the result back.' : 'No readback of the program is published.') : null],
      ['Core can later remove', clone ? 'Its clone ' + clone.into + (program.undo ? ' and what ' + program.undo.argv?.join(' ') + ' undoes' : '. No undo is published.') : null],
      ['Core cannot remove', program.cantRemove], ['Limits', step.cantPromise],
      ['Client version', review.versions ? null : 'Not compared. No client is started to prepare this review.']])));
  }
  const byClient = new Map();
  for (const step of steps) for (const cli of step.clis ?? (step.cli ? [step.cli] : [])) byClient.set(cli, (byClient.get(cli) ?? 0) + 1);
  if (byClient.size) output.push(node('h4', 'Client effects'), list([...byClient].map(([cli, count]) => cli + ' · ' + count + ' changes')));
  if (review?.warnings?.length) output.push(node('h4', 'Review warnings'), list(review.warnings));
  const retained = (entries ?? []).filter(entry => entry.disposition === 'retained');
  if (retained.length) output.push(node('h4', 'Kept because another installed change requires it'), list(retained.map(entry => entry.managementId)));
  for (const entry of entries ?? []) {
    if (entry.reason !== 'plugin-indivisible') continue;
    output.push(section('This item is part of one plugin', hint('The plugin cannot be split. Remove the whole plugin, or switch this item off where the client supports it.'),
      fold('Everything the plugin holds', list(entry.contains ?? entry.files ?? []))));
  }
  return output;
}
