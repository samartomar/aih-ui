import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEnterprisePolicy } from '../server/enterprise-core-policy.mjs';

const stored = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } });
globalThis.location ??= { search: '' };
const { draftFromRecord } = await import('../../src/approved/policy-identity.js');
const { readPolicyAuthoring, savedRule } = await import('../../src/approved/policy-authoring.js');
const { changeText, entryRule, importedEntries } = await import('../../src/approved/policy-entries.js');

const tools = 'f'.repeat(64), extra = 'e'.repeat(64);
const inventory = [
  ...['review', 'notes', 'draft'].map(name => ({ id: 'tools.skill.' + name, kind: 'skill', framework: 'tools' })),
  { id: 'tools.mcp.server', kind: 'mcp', framework: 'tools' }, { id: 'extra.skill.one', kind: 'skill', framework: 'extra' },
];
const shaOf = { tools, extra };
const qualified = id => shaOf[id.split('.')[0]] + '/' + id;
const published = { frameworks: [{ id: tools, frameworkId: 'tools', sha256: tools }, { id: extra, frameworkId: 'extra', sha256: extra }],
  items: inventory.map(item => ({ id: qualified(item.id), itemId: item.id, framework: shaOf[item.framework], kind: item.kind })) };
const versions = { core: '1', catalog: '2', scan: '3' };
const clients = ['claude-code', 'codex'];
const data = { frameworks: published.frameworks, items: published.items, clients: clients.map(id => ({ id })) };
const catalog = { data: { repository: 'https://example.test/catalog', commit: 'c'.repeat(40) }, clients: clients.map(id => ({ id })),
  frameworks: [{ id: 'tools', sha256: tools }, { id: 'extra', sha256: extra }], items: inventory };
const harness = { selectTool: id => ({ status: 'ok', tool: { id, surface: 'cli' } }), listTools: () => ({ tools: [...clients, 'kiro'].map(id => ({ id })) }) };
// Core denies a plan only for a disallowed framework or an applicable prohibition.
const applies = (entry, item, client, repository) => entry.content && (!entry.content.item || entry.content.item === item.id) &&
  (!entry.content.framework || entry.content.framework === item.framework) && (!entry.content.kind || entry.content.kind === item.kind) &&
  !entry.content.recipe && (!entry.scopes || entry.scopes.includes('project')) && (!entry.clients || entry.clients.includes(client)) &&
  (!entry.repositories || entry.repositories.includes(repository));
const contracts = {
  deriveChangeIdentity: ({ change }) => ({ status: 'ok', changeIdentity: 'change-' + change.id }),
  validateOrganizationPolicy: value => new Set(value.entries.map(entry => entry.id)).size === value.entries.length
    ? { status: 'ok', value } : { status: 'invalid', problems: [{ message: 'duplicate entry' }] },
  previewAdmission: ({ organization, request }) => ({ status: 'ok', value: { admitted: request.plan.plan.every(({ item }) => {
    const planned = inventory.find(row => row.id === item);
    return (!organization.sources.frameworks || organization.sources.frameworks.includes(planned.framework)) &&
      !organization.entries.some(entry => entry.obligation === 'prohibited' && applies(entry, planned, request.target.client.id, request.target.repository));
  }) } }),
};
const policyFor = repository => createEnterprisePolicy({ consumer: '/unused', published, summary: { packages: Object.entries(versions).map(([name, version]) => ({ name, version })) },
  repository, core: async () => ({ contracts, harness }), catalog: async () => ({ catalog,
    prepareSelection: ([item]) => ({ requestParts: { plan: { plan: [{ item: item.itemId, framework: item.framework }] } } }) }) });
const APP = 'github.com/example/app', OTHER = 'github.com/example/other';
const policy = policyFor(APP);
const choices = (policyAuthoring, changes = {}) => ({ format: 'aih-workbench-team-selection/1', organization: 'Fixture Org', source: '', versions, clients,
  items: [qualified('tools.skill.review')], files: [], allowPersonal: false, ...(policyAuthoring && { policyAuthoring }), ...changes });
const subject = qualified('tools.skill.notes');
const rule = (obligation, changes = {}) => ({ kind: 'item', subject, obligation, ...changes });
const permit = rule('permitted'), claude = { clients: ['claude-code'] };
const about = document => document.entries.filter(entry => entry.content?.item === 'tools.skill.notes');
const written = document => document.entries.filter(entry => entry.id.startsWith('review-rule-'));
const obligations = document => written(document).map(entry => entry.obligation);
const byId = document => new Map(document.entries.map(entry => [entry.id, JSON.stringify(entry)]));
const readers = async (document, item = subject) => (await policy.openPolicy(document)).itemClients[item] ?? [];

// The page's own path from a published record to a draft.
async function reopen(rules, changes, mcp = 'inherit') {
  const built = await policy.buildPolicy(choices({ rules, mcp }, changes));
  const record = { selection: { clients: built.selection.clients, items: built.selection.items, versions, rules, mcp },
    organization: { name: 'Fixture Org', id: built.content.id, repository: 'a/b', accountable: { name: 'Robin' } }, notes: [], artifacts: [] };
  const draft = draftFromRecord({ draft: {}, workspace: {} }, record, JSON.parse(JSON.stringify(built.content)));
  return { base: built.content, authoring: draft.policyAuthoring };
}
const without = (authoring, removed) => ({ ...authoring, rules: authoring.rules.filter(row => JSON.stringify(row) !== JSON.stringify(removed)) });

const transitions = [
  ['narrow to one client', permit, rule('permitted', claude), ['claude-code']],
  ['widen from one client', rule('permitted', claude), permit, clients],
  ['narrow to user scope', permit, rule('permitted', { scopes: ['user'] }), []],
  ['widen from user scope', rule('permitted', { scopes: ['user'] }), permit, clients],
  ['narrow to one repository', permit, rule('permitted', { repositories: [APP] }), clients],
  ['narrow to another repository', permit, rule('permitted', { repositories: [OTHER] }), []],
  ['widen from another repository', rule('permitted', { repositories: [OTHER] }), permit, clients],
  ['permit to recommend', permit, rule('recommended'), clients],
  ['recommend to permit', rule('recommended'), permit, clients],
  ['permit to require', permit, rule('required'), clients],
  ['require to permit', rule('required'), permit, clients],
  ['permit to prohibit', permit, rule('prohibited'), []],
  ['prohibit to permit', rule('prohibited'), permit, clients],
  ['narrow a prohibition', rule('prohibited'), rule('prohibited', { repositories: [OTHER] }), []],
  ['widen a prohibition', rule('prohibited', { repositories: [OTHER] }), rule('prohibited'), []],
  ['remove a permit', permit, null, []],
  ['remove a narrowed permit', rule('permitted', claude), null, []],
  ['remove a recommendation', rule('recommended'), null, []],
  ['remove a requirement', rule('required', claude), null, []],
  ['remove a prohibition', rule('prohibited'), null, []],
];

for (const [name, before, after, reads] of transitions) {
  test('a rule reopened from the record: ' + name, async () => {
    const { base, authoring } = await reopen([before]);
    const [own] = written(base);
    const draft = after ? savedRule(authoring, after, { rule: before }) : without(authoring, before);
    const result = await policy.reviewPolicy(choices(readPolicyAuthoring(draft)));
    assert.deepEqual(obligations(result.content), after ? [after.obligation] : [], 'No earlier rule stays beside the draft rule.');
    const row = result.changes.find(entry => (entry.previousId ?? entry.id) === own.id);
    assert.equal(row.change, after ? 'changed' : 'removed');
    assert.deepEqual([row.before, row.after], [own, written(result.content)[0]]);
    const text = changeText(row);
    assert.ok(text.includes('before: ' + before.obligation), text);
    assert.equal(text.includes('after: '), Boolean(after), text);
    if (after) assert.ok(text.includes('after: ' + after.obligation), text);
    assert.deepEqual(await readers(result.content), reads, 'A member reads the edited rule only.');
    // Everything else keeps its exact bytes. Only this item's own generated exclusion follows its rule.
    for (const [id, bytes] of byId(base)) {
      const entry = JSON.parse(bytes);
      if (id !== own.id && !(id.startsWith('exclude-') && entry.content.item === 'tools.skill.notes')) assert.equal(byId(result.content).get(id), bytes);
    }
    assert.equal(JSON.stringify(result.content.sources), JSON.stringify(base.sources));
    if (!after) assert.ok(about(result.content).every(entry => entry.obligation === 'prohibited') && about(result.content).length, 'The item is an ordinary unselected item again.');
  });

  test('the same transition on an imported policy without its record: ' + name, async () => {
    const { base } = await reopen([before]);
    const [{ entry, rule: shown }] = importedEntries({ base, rules: [] }, data).filter(row => row.entry.id.startsWith('review-rule-'));
    assert.equal(shown.obligation, before.obligation);
    const start = { rules: [], mcp: 'inherit', base };
    const draft = after ? savedRule(start, after, { entry: entry.id }) : { ...start, removed: [entry.id] };
    const { content, changes } = await policy.buildPolicy(choices(readPolicyAuthoring(draft)));
    assert.deepEqual(obligations(content), after ? [after.obligation] : []);
    const row = changes.find(change => (change.previousId ?? change.id) === entry.id);
    assert.deepEqual([row.change, row.before, row.after], [after ? 'changed' : 'removed', entry, written(content)[0]]);
    for (const [id, bytes] of byId(base)) if (id !== entry.id) assert.equal(byId(content).get(id), bytes);
    if (before.obligation !== 'prohibited' && !after) assert.deepEqual(await readers(content), []);
  });

  test('back to the published rule restores the exact policy: ' + name, async () => {
    const { base, authoring } = await reopen([before]);
    const edited = after ? savedRule(authoring, after, { rule: before }) : without(authoring, before);
    const { content, changes } = await policy.buildPolicy(choices(readPolicyAuthoring(savedRule(edited, before, after && { rule: after }))));
    assert.deepEqual(changes, []);
    assert.deepEqual(byId(content), byId(base));
  });
}

test('a draft that names only its rules and base still replaces the earlier grant for the same content', async () => {
  const { base } = await reopen([permit]);
  for (const next of [rule('permitted', claude), rule('recommended'), rule('required'), rule('prohibited')]) {
    const { content, changes } = await policy.buildPolicy(choices({ rules: [next], mcp: 'inherit', base }));
    assert.deepEqual(obligations(content), [next.obligation]);
    assert.ok(changes.some(row => row.change === 'changed' && row.before.obligation === 'permitted' && row.after.obligation === next.obligation));
  }
});

test('an untouched reopened policy keeps every byte, also when an item has both a rule and a selection', async () => {
  for (const [rules, changes] of [[[permit], {}], [[permit, rule('recommended', { scopes: ['project', 'user'] })], {}], [[rule('permitted', claude)], {}],
    [[permit], { items: [qualified('tools.skill.review'), subject] }], [[{ kind: 'framework', subject: extra, obligation: 'permitted' }], {}]]) {
    const { base, authoring } = await reopen(rules, changes);
    const { content, changes: shown } = await policy.buildPolicy(choices(authoring, changes));
    assert.deepEqual(shown, []);
    assert.deepEqual(byId(content), byId(base));
    assert.equal(JSON.stringify(content.sources), JSON.stringify(base.sources));
  }
});

test('an untouched reopened MCP choice keeps every byte, and changing it replaces its own entries', async () => {
  const server = { items: [qualified('tools.skill.review'), qualified('tools.mcp.server')] };
  for (const mcp of ['decline', 'grant']) {
    const { base, authoring } = await reopen([permit], server, mcp);
    const { content, changes } = await policy.buildPolicy(choices(authoring, server));
    assert.deepEqual(changes, []);
    assert.deepEqual(byId(content), byId(base));
  }
  const { authoring } = await reopen([permit], server, 'decline');
  const { content } = await policy.buildPolicy(choices({ ...authoring, mcp: 'grant' }, server));
  assert.equal(content.entries.some(entry => entry.id.startsWith('mcp-decline-')), false);
  assert.ok(content.entries.some(entry => entry.obligation === 'permitted' && entry.content?.item === 'tools.mcp.server'));
});

test('a CLI taken out of a reopened selection is prohibited for every selected item', async () => {
  const { authoring } = await reopen([]);
  const { content } = await policy.buildPolicy(choices(authoring, { clients: ['claude-code'] }));
  assert.deepEqual(await readers(content, qualified('tools.skill.review')), ['claude-code']);
  assert.ok(content.entries.some(entry => entry.obligation === 'prohibited' && entry.content?.item === 'tools.skill.review' && entry.clients?.includes('codex')));
});

test('a rule edited through every effect over several publications ends where it started', async () => {
  let rules = [permit], base, seen = [];
  for (const next of [rule('permitted', claude), rule('recommended'), rule('required', { clients: ['codex'] }), rule('prohibited'), rule('permitted', claude), permit]) {
    const authoring = base ? { rules, mcp: 'inherit', base, starting: { rules, items: choices().items, mcp: 'inherit' } } : (await reopen(rules)).authoring;
    const { content, changes } = await policy.buildPolicy(choices(savedRule(authoring, next, { rule: rules[0] })));
    assert.deepEqual(obligations(content), [next.obligation]);
    assert.deepEqual(changes.map(row => row.change), ['changed']);
    seen.push(await readers(content));
    base = content;
    rules = [next];
  }
  assert.deepEqual(seen, [['claude-code'], clients, ['codex'], [], ['claude-code'], clients]);
  assert.deepEqual(byId(base), byId((await reopen([permit])).base));
});

test('a second rule on the same content leaves the first entry alone', async () => {
  const { base, authoring } = await reopen([permit]);
  const [own] = written(base);
  const second = rule('required', claude);
  const { content, changes } = await policy.buildPolicy(choices(savedRule(authoring, second, null)));
  assert.deepEqual(content.entries.find(entry => entry.id === own.id), own);
  assert.deepEqual(changes.map(row => [row.change, row.after.obligation]), [['added', 'required']]);
  // The published result reopens, and each rule still names its own entry.
  const next = { ...authoring, base: content, rules: [permit, second], starting: { rules: [permit, second], items: choices().items } };
  const removed = await policy.buildPolicy(choices(without(next, permit)));
  assert.deepEqual(obligations(removed.content), ['required']);
  assert.deepEqual(removed.changes.map(row => [row.change, row.id]), [['removed', own.id]]);
});

test('an item with a rule and a selection follows the narrowed rule', async () => {
  const both = { items: [qualified('tools.skill.review'), subject] };
  const { authoring } = await reopen([permit], both);
  const narrow = await policy.buildPolicy(choices(savedRule(authoring, rule('permitted', claude), { rule: permit }), both));
  assert.deepEqual(await readers(narrow.content), ['claude-code']);
});

test('an item taken out of a reopened selection loses its grant', async () => {
  const { authoring, base } = await reopen([], { items: [qualified('tools.skill.review'), subject] });
  assert.deepEqual(await readers(base), clients);
  const { content, changes } = await policy.buildPolicy(choices(authoring));
  assert.deepEqual(await readers(content), []);
  assert.deepEqual(about(content).map(entry => entry.obligation), ['prohibited']);
  assert.ok(changes.some(row => row.change === 'removed' && row.before.obligation === 'permitted' && row.before.content.item === 'tools.skill.notes'));
});

test('a framework only a removed rule brought in leaves the allowed frameworks, and the review shows it', async () => {
  const allowed = { kind: 'framework', subject: extra, obligation: 'permitted' };
  const { authoring, base } = await reopen([allowed]);
  assert.deepEqual(base.sources.frameworks, ['tools', 'extra']);
  const { content, changes } = await policy.buildPolicy(choices(without(authoring, allowed)));
  assert.deepEqual(content.sources, { ...base.sources, frameworks: ['tools'] });
  assert.ok(changes.some(row => row.id === 'sources.frameworks' && row.before.frameworks.length === 2 && row.after.frameworks.length === 1));
  assert.deepEqual(await readers(content, qualified('extra.skill.one')), []);
});

test('a kind rule reopened from the record is narrowed and removed like any other', async () => {
  const kind = { kind: 'kind', subject: 'mcp', obligation: 'permitted' };
  const { authoring } = await reopen([kind]);
  const narrowed = await policy.buildPolicy(choices(savedRule(authoring, { ...kind, clients: ['codex'] }, { rule: kind })));
  assert.deepEqual(written(narrowed.content).map(entry => entry.clients), [['codex']]);
  assert.deepEqual(written((await policy.buildPolicy(choices(without(authoring, kind)))).content), []);
});

test('duplicate rules and entries the starting policy does not hold are refused', async () => {
  const { base, authoring } = await reopen([permit]);
  await assert.rejects(policy.buildPolicy(choices({ ...authoring, rules: [permit, { ...permit }] })), /distinct framework defaults/);
  const [own] = written(base);
  for (const bad of [{ removed: ['not-there'] }, { removed: [own.id, own.id] }, { starting: { rules: [{ kind: 'other' }], items: [] } }, { starting: { rules: [], items: 'x' } }]) {
    await assert.rejects(policy.buildPolicy(choices({ rules: [], mcp: 'inherit', base, ...bad })), /does not hold/);
  }
  await assert.rejects(policy.buildPolicy(choices({ rules: [], mcp: 'inherit', removed: ['x'] })), /does not hold/);
});

test('an entry the form cannot express is shown, stays until removed, and is removable', async () => {
  const { base: made } = await reopen([]);
  const odd = [
    { id: 'any-client', obligation: 'permitted', scopes: ['project'], content: { item: 'tools.skill.notes', framework: 'tools' } },
    { id: 'recipe-entry', obligation: 'prohibited', content: { recipe: { id: 'some-recipe' } } },
    { id: 'other-registry-client', obligation: 'permitted', scopes: ['project'], clients: ['kiro'], content: { kind: 'skill' } },
    { id: 'unknown-item', obligation: 'permitted', scopes: ['project'], clients, content: { item: 'gone.skill.x', framework: 'gone' } },
  ];
  for (const entry of odd) {
    assert.equal(entryRule(entry, data), null, entry.id);
    const base = { ...made, entries: [...made.entries, entry] };
    const shown = importedEntries({ base, rules: [rule('permitted', claude)] }, data);
    assert.ok(shown.some(row => row.entry.id === entry.id && row.rule === null));
    const kept = await policy.reviewPolicy(choices({ rules: [rule('permitted', claude)], mcp: 'inherit', base }));
    assert.deepEqual(kept.content.entries.find(row => row.id === entry.id), entry);
    assert.equal(kept.retained.some(row => row.id === entry.id), entry.id === 'any-client', 'The review names an entry kept beside a draft rule.');
    const gone = await policy.buildPolicy(choices({ rules: [], mcp: 'inherit', base, removed: [entry.id] }));
    assert.deepEqual(gone.changes.map(row => [row.change, row.id]), [['removed', entry.id]]);
  }
});

test('an imported grant under its own identifier is replaced only when it is the entry edited', async () => {
  const { base: made } = await reopen([]);
  const peer = { id: 'peer', obligation: 'permitted', scopes: ['project'], clients, content: { item: 'tools.skill.notes', framework: 'tools' } };
  const base = { ...made, entries: [...made.entries.filter(entry => !about(made).includes(entry)), peer] };
  const edited = await policy.buildPolicy(choices(readPolicyAuthoring(savedRule({ rules: [], mcp: 'inherit', base }, rule('permitted', claude), { entry: 'peer' }))));
  assert.deepEqual(await readers(edited.content), ['claude-code']);
  assert.deepEqual(edited.changes.map(row => [row.change, row.previousId, row.before]), [['changed', 'peer', peer]]);
  const beside = await policy.buildPolicy(choices({ rules: [rule('permitted', claude)], mcp: 'inherit', base }));
  assert.deepEqual(beside.retained, [peer], 'A separate rule keeps it, and the review says so.');
});

test('a removed imported grant is not written again by the same selection', async () => {
  const { base } = await reopen([]);
  const granted = base.entries.find(entry => entry.id.startsWith('selected-'));
  const { content } = await policy.buildPolicy(choices({ rules: [], mcp: 'inherit', base, removed: [granted.id] }));
  assert.equal(content.entries.some(entry => entry.id === granted.id), false);
  assert.deepEqual(await readers(content, qualified('tools.skill.review')), []);
});

test('granting and declining MCP configuration replace each other on a starting policy', async () => {
  const mcp = document => document.entries.filter(entry => entry.content?.kind === 'mcp').map(entry => entry.obligation);
  const declined = await policy.buildPolicy(choices({ rules: [], mcp: 'decline' }));
  const granted = await policy.buildPolicy(choices({ rules: [], mcp: 'grant', base: declined.content }));
  assert.deepEqual(mcp(granted.content), ['permitted']);
  const again = await policy.buildPolicy(choices({ rules: [], mcp: 'decline', base: granted.content }));
  assert.deepEqual(mcp(again.content), ['prohibited']);
});

// Every rule one subject can have, beside every other, with the chosen CLIs changed at the same time.
const variants = ['permitted', 'recommended', 'required', 'prohibited'].flatMap(obligation =>
  [undefined, ['claude-code'], ['codex'], clients].flatMap(only => [undefined, ['user'], ['project', 'user']].flatMap(scopes =>
    [undefined, [APP], [OTHER]].map(repositories => ({ obligation, ...(only && { clients: only }), ...(scopes && { scopes }), ...(repositories && { repositories }) })))));
const plainValues = entry => JSON.stringify([entry.obligation, entry.scopes, entry.clients, entry.repositories ?? null, entry.content]);
const expected = (row, chosen, content) => JSON.stringify([row.obligation, row.scopes ?? ['project'], row.clients ?? chosen, row.repositories ?? null, content]);
const permitted = (entries, client) => {
  const holds = entry => (!entry.scopes || entry.scopes.includes('project')) && (!entry.clients || entry.clients.includes(client)) &&
    (!entry.repositories || entry.repositories.includes(APP));
  return entries.some(entry => entry.obligation !== 'prohibited' && holds(entry)) && !entries.some(entry => entry.obligation === 'prohibited' && holds(entry));
};
// The review must name each entry that differs, with both values in words, and nothing else.
function assertReviewed(base, content, changes) {
  const before = byId(base), after = byId(content), named = new Set(changes.flatMap(row => [row.id, row.previousId]));
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (id.startsWith('review-rule-') || about(base).concat(about(content)).some(entry => entry.id === id)) assert.equal(named.has(id), before.get(id) !== after.get(id), id);
  }
  for (const row of changes) {
    const text = changeText(row);
    for (const [word, entry] of [['before: ', row.before], ['after: ', row.after]]) {
      assert.equal(text.includes(word), Boolean(entry));
      if (entry?.obligation) assert.ok(text.includes(word + entry.obligation) && (entry.clients ?? []).every(client => text.includes(client)), text);
    }
  }
}
async function assertResult(result, base, rows, chosen, content) {
  assert.deepEqual(written(result.content).map(plainValues).toSorted(), rows.map(row => expected(row, chosen, content)).toSorted(), JSON.stringify(rows));
  assert.equal(new Set(result.entryIds).size, rows.length, 'Each rule has its own entry.');
  assertReviewed(base, result.content, result.changes);
}

for (const first of ['permitted', 'recommended', 'required', 'prohibited']) {
  for (const [from, to] of [[['claude-code'], clients], [clients, ['claude-code']]]) {
    test('two rules on one item never share an entry: ' + first + ' first, chosen CLIs ' + from + ' to ' + to, async () => {
      const content = { item: 'tools.skill.notes', framework: 'tools' };
      for (const a of variants.filter(row => row.obligation === first)) {
        const one = rule(a.obligation, a);
        const { base, authoring } = await reopen([one], { clients: from });
        for (const b of variants) {
          const two = rule(b.obligation, b), draft = savedRule(authoring, two, null);
          const result = await policy.buildPolicy(choices(readPolicyAuthoring(draft), { clients: to }));
          await assertResult(result, base, draft.rules, to, content);
          if (!b.scopes && !b.repositories) {
            const entries = [...draft.rules.map(row => ({ ...row, scopes: row.scopes ?? ['project'], clients: row.clients ?? to })),
              ...about(result.content).filter(entry => !entry.id.startsWith('review-rule-'))];
            assert.deepEqual(await readers(result.content), clients.filter(client => permitted(entries, client)), JSON.stringify(draft.rules));
          }
          // Published and reopened, each of the two rules is removed alone and leaves the other.
          if (draft.rules.length === 2 && !a.scopes && !b.scopes) {
            const next = { rules: draft.rules, mcp: 'inherit', base: result.content, starting: { rules: draft.rules, items: choices().items, mcp: 'inherit' } };
            const same = await policy.buildPolicy(choices(next, { clients: to }));
            assert.deepEqual(same.changes, []);
            for (const gone of draft.rules) {
              const left = await policy.buildPolicy(choices(without(next, gone), { clients: to }));
              await assertResult(left, result.content, draft.rules.filter(row => row !== gone), to, content);
            }
          }
        }
      }
    });
  }
}

for (const [kind, target, content] of [['framework', tools, { framework: 'tools' }], ['kind', 'mcp', { kind: 'mcp' }]]) {
  test('two rules on one ' + kind + ' never share an entry', async () => {
    const rules = variants.filter(row => !row.scopes).map(row => ({ kind, subject: target, ...row }));
    for (const one of rules) {
      const { base, authoring } = await reopen([one], { clients: ['claude-code'] });
      for (const two of rules) {
        const draft = savedRule(authoring, two, null);
        await assertResult(await policy.buildPolicy(choices(readPolicyAuthoring(draft))), base, draft.rules, clients, content);
      }
    }
  });
}

test('a prohibition for every chosen CLI keeps its entry beside one that names the CLI it had', async () => {
  for (const obligation of ['prohibited', 'permitted']) {
    for (const order of [rules => rules, rules => rules.toReversed()]) {
      const broad = rule(obligation), exact = rule(obligation, claude);
      const { base, authoring } = await reopen([broad], { clients: ['claude-code'] });
      const [own] = written(base);
      const result = await policy.reviewPolicy(choices(readPolicyAuthoring({ ...authoring, rules: order([broad, exact]) })));
      assert.deepEqual(result.content.entries.find(entry => entry.id === own.id).clients, clients);
      assert.equal(written(result.content).length, 2);
      const rows = result.changes.filter(row => row.id.startsWith('review-rule-'));
      assert.deepEqual(rows.map(row => row.change).toSorted(), ['added', 'changed']);
      assert.deepEqual(rows.find(row => row.change === 'changed').before, own);
      assert.deepEqual(await readers(result.content), obligation === 'permitted' ? clients : []);
      assert.equal(result.itemAdmission.length, 2);
      // The same without the record: the rule for every CLI takes the shared entry.
      const imported = await policy.buildPolicy(choices({ rules: order([exact, broad]), mcp: 'inherit', base }));
      assert.deepEqual(imported.content.entries.find(entry => entry.id === own.id).clients, clients);
      assert.equal(new Set(imported.entryIds).size, 2);
      if (obligation === 'prohibited') assert.deepEqual(await readers(imported.content), []);
    }
  }
});

test('an entry with the same values that no rule wrote stays listed', async () => {
  const { base: made, authoring } = await reopen([permit]);
  const twin = { ...written(made)[0], id: 'review-rule-' + '0'.repeat(24) };
  const base = { ...made, entries: [...made.entries, twin] };
  assert.equal(importedEntries({ ...authoring, base }, data).filter(row => row.entry.id.startsWith('review-rule-')).length, 1);
});

test('a review says in words when a file entry gains or loses the permission to be removed', () => {
  const entry = { id: 'a', obligation: 'permitted', change: { identity: 'sha256:x' }, inputs: { name: { fixed: 'a.md' } }, lifecycle: { replace: false } };
  const open = { ...entry, lifecycle: { replace: false, remove: true } };
  const [before, after] = changeText({ change: 'changed', before: entry, after: open }).split(' · after: ');
  assert.ok(!before.includes('removal permitted') && after.endsWith('removal permitted'));
  assert.ok(!changeText({ change: 'changed', before: open, after: entry }).split(' · after: ')[1].includes('removal permitted'));
  assert.ok(!changeText({ change: 'added', after: { ...open, lifecycle: { remove: 'yes' } } }).includes('removal permitted'));
});
