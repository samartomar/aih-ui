// Policy entries as an author reads them, and the draft rule that writes the same entry when the rule form can express it.
const same = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const placements = ['project', 'user', 'project,user'];
const list = (values, all) => Array.isArray(values) ? values.join(', ') : all;

export const entryText = entry => !entry ? 'None' : !entry.obligation ? JSON.stringify(entry) : [entry.obligation,
  entry.content ? [entry.content.framework, entry.content.item, entry.content.kind && 'kind ' + entry.content.kind,
    entry.content.recipe && 'recipe ' + entry.content.recipe.id].filter(Boolean).join(' / ') || 'all content'
    : entry.change ? 'change ' + (entry.inputs?.name?.fixed ?? entry.change.identity) : '',
  'scopes: ' + list(entry.scopes, 'any'), 'CLIs: ' + list(entry.clients, 'any'), 'repositories: ' + list(entry.repositories, 'any'),
  entry.change && entry.lifecycle?.remove === true ? 'removal permitted' : ''].filter(Boolean).join(' · ');

/** The rule that writes exactly this entry, or null when the form cannot express it. */
export function entryRule(entry, data) {
  const { content, clients, scopes, repositories } = entry ?? {};
  if (!content || Object.keys(entry).some(key => !['id', 'obligation', 'content', 'clients', 'scopes', 'repositories'].includes(key)) ||
    !Array.isArray(clients) || !clients.length || clients.some(id => !data.clients.some(client => client.id === id)) ||
    !Array.isArray(scopes) || !placements.includes(scopes.join(','))) return null;
  const keys = Object.keys(content).sort().join(',');
  const framework = data.frameworks.find(row => (row.frameworkId ?? row.name) === content.framework);
  const item = keys === 'framework,item' && framework && data.items.find(row => row.itemId === content.item && row.framework === framework.id);
  const target = item ? ['item', item.id] : keys === 'framework' && framework ? ['framework', framework.id]
    : keys === 'kind' && data.items.some(row => row.kind === content.kind) ? ['kind', content.kind] : null;
  return target && { kind: target[0], subject: target[1], obligation: entry.obligation, clients,
    ...(scopes.join(',') !== 'project' && { scopes }), ...(repositories && { repositories }) };
}

// Whether an entry is the one a draft or starting rule writes. A rule without CLIs covers every chosen CLI.
export function sameRuleEntry(entry, rule, data) {
  const written = entryRule(entry, data);
  return Boolean(written) && /^review-rule-/.test(entry.id) && ['kind', 'subject', 'obligation', 'scopes', 'repositories'].every(key => same(written[key], rule[key])) &&
    (!rule.clients || same(written.clients, rule.clients));
}

/** The starting policy's entries that none of its rules owns (or no draft rule, when its rules are unknown), each with the rule that could replace it. */
export function importedEntries({ base, rules, starting }, data) {
  const owned = new Set();
  // A rule that names its CLIs first: one without them can be any entry with the same values. A kept rule is counted once.
  for (const rule of (starting?.rules ?? rules).toSorted((a, b) => Number(!a.clients) - Number(!b.clients))) {
    const entry = base.entries.find(row => !owned.has(row.id) && sameRuleEntry(row, rule, data));
    if (entry) owned.add(entry.id);
  }
  return base.entries.filter(entry => !owned.has(entry.id)).map(entry => ({ entry, rule: entryRule(entry, data) }));
}

/** One changed entry of a policy review, with its values before and after. */
export const changeText = row => [({ added: 'Added', changed: 'Changed', removed: 'Removed' })[row.change] ?? row.change,
  row.previousId ? 'was ' + row.previousId : '', row.before ? 'before: ' + entryText(row.before) : '',
  row.after ? 'after: ' + entryText(row.after) : ''].filter(Boolean).join(' · ');
