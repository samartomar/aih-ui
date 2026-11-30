import { checkedRules, narrowedRule, ruleCandidates, ruleEntryId, ruleKey } from './policy-rules.mjs';

// How a draft builds on a starting policy. Each rule is bound to the entry it wrote there, so an edit replaces exactly
// that entry and a removal removes it. Everything no draft rule or removal names keeps its exact bytes.
const same = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const sameContent = (left, right) => Boolean(left && right) && ['item', 'framework', 'kind', 'recipe'].every(name => same(left[name], right[name]));
const sameEntry = (left, right) => Boolean(left) && Object.keys(left).length === Object.keys(right).length &&
  Object.keys(right).every(key => same(left[key], right[key]));
const writtenByRule = id => /^review-rule-[a-f0-9]{24}$/.test(id);
const within = (content, item) => Boolean(content?.framework) && content.framework === item.framework &&
  (content.item === undefined || content.item === item.item);

/** Checks what a draft declares about its starting policy. Returns null when it names an entry that policy does not hold. */
export function checkedStarting({ base, starting, removed }) {
  if (starting === undefined && removed === undefined) return {};
  const ids = new Set(Array.isArray(base?.entries) ? base.entries.map(entry => entry?.id) : []);
  const rules = starting === undefined ? [] : checkedRules(starting?.rules);
  const items = starting?.items ?? [];
  if (!rules || !Array.isArray(items) || items.length > 256 || items.some(item => typeof item !== 'string') ||
    (starting !== undefined && (!base || !['inherit', 'grant', 'decline'].includes(starting.mcp ?? 'inherit'))) || (removed !== undefined && (!Array.isArray(removed) ||
      new Set(removed).size !== removed.length || removed.some(id => !ids.has(id))))) return null;
  return { ...(starting !== undefined && { starting: { rules, items, mcp: starting.mcp ?? 'inherit' } }), ...(removed?.length && { removed }) };
}

// The entry each rule wrote. An identifier made from the whole rule names its entry. The identifier made from the content
// alone belongs to a rule without limits before any other. An entry belongs to one rule only.
function writtenEntries(entries, rules, selectorOf, taken = new Set()) {
  const owner = new Map();
  const claim = (rule, id) => {
    const entry = entries.get(id);
    if (owner.has(rule) || taken.has(id) || entry?.obligation !== rule.obligation || !sameContent(entry.content, selectorOf(rule)) ||
      !same(entry.scopes, rule.scopes ?? ['project']) || !same(entry.repositories, rule.repositories) ||
      (rule.clients && !same(entry.clients, rule.clients))) return;
    owner.set(rule, entry);
    taken.add(id);
  };
  for (const rule of rules) claim(rule, ruleCandidates(rule)[1]);
  for (const rule of rules.toSorted((a, b) => Number(narrowedRule(a)) - Number(narrowedRule(b)))) claim(rule, ruleCandidates(rule)[0]);
  return owner;
}

/**
 * `ids` gives each draft rule its entry. `dropped` holds the entries the draft replaces or removes, and `lost` the rules of
 * the starting policy that the draft no longer has.
 */
export function boundRules({ base, rules, selectorOf, starting, removed = [] }) {
  const before = new Map((base?.entries ?? []).map(entry => [entry.id, entry]));
  const draft = new Map(rules.map(rule => [ruleKey(rule), rule]));
  const owned = new Map(), dropped = new Set(removed), lost = [], taken = new Set();
  for (const [rule, entry] of writtenEntries(before, starting?.rules ?? [], selectorOf)) {
    if (draft.has(ruleKey(rule))) { owned.set(draft.get(ruleKey(rule)), entry); taken.add(entry.id); }
    else { dropped.add(entry.id); lost.push(rule); }
  }
  for (const [rule, entry] of writtenEntries(before, rules.filter(rule => !owned.has(rule)), selectorOf, taken)) owned.set(rule, entry);
  const ids = new Map(rules.map(rule => [rule, owned.get(rule)?.id ?? ruleEntryId(rules, rule)]));
  const current = new Set(ids.values());
  // Without the rules a starting policy was written from, a draft rule replaces what an earlier rule wrote for the same
  // content. A prohibition with its own identifier stays until it is edited or removed itself.
  for (const [id, entry] of before) {
    if (!current.has(id) && writtenByRule(id) && entry.obligation !== 'prohibited' &&
      rules.some(rule => sameContent(entry.content, selectorOf(rule)))) dropped.add(id);
  }
  return { ids, dropped, lost };
}

/**
 * The draft's entries on its starting policy. `generated` are the entries the selection writes, `merge` places them on the
 * starting entries, and `entryId` names one generated entry.
 */
export function startFrom({ base, bound, ruleEntries, rules, selectorOf, generated, selected, starting, removed = [], mcpChanged = false, items, merge, entryId }) {
  const held = new Map(base.entries.map(entry => [entry.id, entry]));
  const key = item => JSON.stringify([item.framework, item.item]);
  const started = new Set(starting?.items ?? []);
  const gone = id => removed.includes(id);
  const covered = item => ruleEntries.some(entry => within(entry.content, item));
  const lost = bound.lost.map(selectorOf).filter(content => content?.framework);
  // A rule or the MCP choice of the starting policy already stood in for a selected item's own grant. Nothing brings that
  // grant back until the rule is gone or the choice changes.
  const replaced = item => started.has(key(item)) && !held.has(entryId('selected', key(item)));
  const released = item => !covered(item) && (mcpChanged || lost.some(content => within(content, item)));
  const standing = generated.filter(entry => !gone(entry.id) && (!entry.content?.item || !replaced(entry.content) || released(entry.content)));
  const result = merge({ ...base, entries: base.entries.filter(entry => !bound.dropped.has(entry.id)) }, standing);
  const deselected = items.filter(item => started.has(key(item)) && !selected.has(key(item)));
  for (const item of deselected) {
    for (const prefix of ['selected', 'other-clis', 'other-scope']) {
      const id = entryId(prefix, key(item));
      if (sameContent(result.get(id)?.content, item)) result.delete(id);
    }
  }
  // A framework that only a removed rule or item brought in leaves the allowed frameworks with it.
  let frameworks = base.sources?.frameworks;
  const used = framework => [...selected].some(entry => JSON.parse(entry)[0] === framework) ||
    ruleEntries.some(entry => entry.content.framework === framework) ||
    [...result.values()].some(entry => entry.content?.framework === framework && entry.obligation !== 'prohibited');
  const unused = new Set([...lost, ...deselected].map(content => content.framework).filter(framework => !used(framework)));
  if (frameworks?.some(framework => unused.has(framework))) frameworks = frameworks.filter(framework => !unused.has(framework));
  const added = new Set(starting ? rules.filter(rule => !starting.rules.some(row => ruleKey(row) === ruleKey(rule))) : []);
  for (const item of items) {
    const id = entryId('exclude', key(item));
    const exclude = { id, obligation: 'prohibited', content: { item: item.item, framework: item.framework } };
    const broad = (entry, index) => within(entry.content, item) && !narrowedRule(rules[index]);
    const wide = (entry, index) => entry.obligation !== 'prohibited' && broad(entry, index) && added.has(rules[index]);
    if (sameEntry(held.get(id), exclude) && ruleEntries.some(wide)) result.delete(id);
    const freed = deselected.includes(item) || lost.some(content => within(content, item));
    if (freed && !selected.has(key(item)) && !gone(id) && (!frameworks || frameworks.includes(item.framework)) &&
      !ruleEntries.some(broad) && ![...ruleEntries, ...result.values()].some(entry => entry.obligation !== 'prohibited' && (sameContent(entry.content, item) ||
        ruleEntries.includes(entry) && within(entry.content, item)))) result.set(id, exclude);
  }
  // An unchanged rule keeps the exact entry, whatever order its fields were written in.
  for (const entry of ruleEntries) result.set(entry.id, sameEntry(held.get(entry.id), entry) ? held.get(entry.id) : entry);
  return { proposed: result, sources: same(frameworks, base.sources?.frameworks) ? base.sources : { ...base.sources, frameworks } };
}

/** Entries of the starting policy that select the same content as a draft rule and stay in force beside it. */
export const alsoSelected = (entries, ruleEntries) => entries.filter(entry => entry.content && !ruleEntries.some(rule => rule.id === entry.id) &&
  ruleEntries.some(rule => sameContent(entry.content, rule.content)));

/** Added, changed and removed entries with their earlier and later values. A rule that takes a new identifier is one change. */
export function compareEntries(before, after, replaced = new Set()) {
  const original = new Map(before.map(entry => [entry.id, entry]));
  const proposed = new Map(after.map(entry => [entry.id, entry]));
  const rows = [], taken = new Set();
  for (const [id, entry] of original) {
    const next = proposed.get(id);
    if (next && JSON.stringify(entry) === JSON.stringify(next)) continue;
    const successor = next || !replaced.has(id) ? undefined : after.find(row => !original.has(row.id) && !taken.has(row.id) &&
      writtenByRule(row.id) && sameContent(row.content, entry.content));
    if (successor) taken.add(successor.id);
    rows.push({ id: successor?.id ?? id, ...(successor && { previousId: id }), change: next || successor ? 'changed' : 'removed',
      before: entry, after: next ?? successor });
  }
  for (const [id, entry] of proposed) if (!original.has(id) && !taken.has(id)) rows.push({ id, change: 'added', after: entry });
  return rows;
}
