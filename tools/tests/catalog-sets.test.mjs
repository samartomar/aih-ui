import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuredSets, createCatalogSets } from '../server/catalog-sets.mjs';

const one = '1'.repeat(40), two = '2'.repeat(40), bad = '3'.repeat(40);
const published = (commit, changes = {}) => ({ catalogPin: { repository: 'https://example.invalid/catalog', commit }, frameworks: [{ sha256: commit + 'f', frameworkId: 'fw', name: 'Framework' }],
  items: ['a', 'b', ...(commit === one ? ['gone'] : [])].map(itemId => ({ id: commit + '/' + itemId, itemId, title: itemId, framework: commit + 'f', contentSha256: itemId + (changes[itemId] ?? ''), scanKey: 'key-' + itemId + (changes[itemId] ?? '') })) });

async function bench(t, { extra = [], authority, verify = async directory => ({ status: 'verified', checked: { commit: /[123]{40}/.exec(directory)[0] } }), hold } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aih-catalog-sets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = [];
  for (const commit of [two, bad]) {
    const directory = join(root, commit);
    await mkdir(join(directory, 'public'), { recursive: true });
    await writeFile(join(directory, 'public', 'catalog.json'), JSON.stringify({ data: { repository: 'https://example.invalid/catalog', commit } }));
    directories.push(directory);
  }
  directories.push(...extra.map(name => join(root, name)));
  const closed = [], activated = [], built = [], environments = [];
  const sets = await createCatalogSets({ directories, verify, authority, packages: [{ name: 'core', version: '1' }],
    service: async (request, env) => { environments.push(env); return { ok: true, evidence: request.items.map(row => ({ item: row.id, status: 'read', scanKey: row.scanKey, summarySha256: row.scanKey })) }; },
    build: async inputs => {
      built.push(inputs?.directory ?? 'default');
      if (inputs) await hold;
      const commit = !inputs ? one : inputs.directory.endsWith(two) ? two : one;
      return { identities: { published: published(commit, commit === two ? { a: '!' } : {}) }, activate: () => activated.push(commit), close: () => closed.push(commit) };
    } });
  const server = createServer(async (request, response) => { if (!await sets.handle(request, response, new URL(request.url, 'http://x').pathname)) response.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => {
    const response = await fetch(origin + '/api/catalog-sets' + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json', ...headers } });
    return { status: response.status, body: await response.json() };
  };
  return { sets, call, closed, activated, environments, built, root };
}

test('selecting a set replaces the whole adapter and closes the reviews of the earlier one', async t => {
  const { sets, call, closed, activated } = await bench(t);
  assert.equal(sets.current().identities.published.catalogPin.commit, one);
  assert.equal((await call('/select', { commit: two })).status, 200);
  assert.equal(sets.current().identities.published.catalogPin.commit, two);
  assert.deepEqual([closed, activated], [[one], [one, two]]);
  assert.ok(sets.env().AIH_APPROVED_CATALOG_INPUTS.endsWith(two));
  assert.equal((await call('')).body.sets.find(set => set.active).commit, two);
});

test('a set whose data differs from its pin, an unknown commit and a foreign origin are refused', async t => {
  const { sets, call } = await bench(t);
  assert.equal((await call('/select', { commit: bad })).status, 409);
  assert.equal((await call('/select', { commit: '9'.repeat(40) })).status, 404);
  assert.equal((await call('/select', { commit: '../' + two })).status, 404);
  assert.equal((await call('/select', { commit: two }, { origin: 'http://evil.invalid' })).status, 403);
  assert.equal(sets.current().identities.published.catalogPin.commit, one);
});

test('a comparison names changed, unchanged and removed choices and their evidence', async t => {
  const { sets, call, environments } = await bench(t);
  const { body } = await call('/compare', { commit: two, items: ['a', 'b', 'gone'].map(name => one + '/' + name) });
  assert.deepEqual(body.items.map(row => [row.itemId, row.status, row.evidence.same]), [['a', 'changed', false], ['b', 'unchanged', true], ['gone', 'removed', false]]);
  assert.equal(body.items[1].to, two + '/b');
  assert.deepEqual(body.frameworkIds, [[one + 'f', two + 'f']]);
  assert.equal(environments.length, 2);
  assert.equal(sets.current().identities.published.catalogPin.commit, one, 'A comparison does not open the other set.');
});

test('configured sets are absolute host paths', () => {
  assert.deepEqual(configuredSets({}), []);
  assert.throws(() => configuredSets({ AIH_APPROVED_CATALOG_SETS: 'relative/path' }));
});

test('a comparison and a failed selection leave the policy handlers of the open set in place', async t => {
  const { call, activated, closed } = await bench(t);
  assert.deepEqual(activated, [one], 'The host default is activated once.');
  await call('/compare', { commit: two, items: [one + '/a'] });
  assert.equal((await call('/select', { commit: bad })).status, 409);
  assert.deepEqual(activated, [one]);
  assert.deepEqual(closed, [one], 'Only the set that failed to open was closed.');
});

test('the read, build and admission handlers stay with the open set during and after a comparison', async t => {
  // Built as the product builds it: one GitHub module holds the handlers, and an adapter sets them when activated.
  const { createApprovedAdapter } = await import('../server/approved.mjs');
  const root = await mkdtemp(join(tmpdir(), 'aih-set-handlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'service'), { recursive: true });
  await writeFile(join(root, 'service', 'core-service.mjs'),
    "process.stdout.write(JSON.stringify({ ok: true, state: 'read-only', items: [], frameworks: [], problems: [], catalogPin: { repository: 'r', commit: process.env.SET ?? '" + one + "' } }));");
  const held = [];
  const enterpriseGithub = { hasDestination: true, setPolicyHandlers: handlers => held.push(handlers), readPolicy: async () => ({}) };
  const directory = join(root, two);
  await mkdir(join(directory, 'public'), { recursive: true });
  await writeFile(join(directory, 'public', 'catalog.json'), JSON.stringify({ data: { repository: 'r', commit: two } }));
  const mismatch = join(root, bad);
  await mkdir(join(mismatch, 'public'), { recursive: true });
  await writeFile(join(mismatch, 'public', 'catalog.json'), JSON.stringify({ data: { repository: 'r', commit: bad } }));
  const sets = await createCatalogSets({ directories: [directory, mismatch], service: async () => ({ ok: true, evidence: [] }),
    verify: async path => ({ status: 'verified', checked: { commit: path.endsWith(two) ? two : bad } }),
    build: inputs => createApprovedAdapter(root, { enterpriseGithub, summary: { packages: [] }, project: root,
      inputs: inputs && { ...inputs, env: { ...inputs.env, SET: inputs.directory.endsWith(two) ? two : one } } }) });
  const server = createServer(async (request, response) => { await sets.handle(request, response, new URL(request.url, 'http://x').pathname); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); sets.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body) => fetch(origin + '/api/catalog-sets' + path, { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json' } }).then(response => response.status);
  const initial = held.at(-1);
  assert.equal(held.length, 1);
  assert.deepEqual(await Promise.all([post('/compare', { commit: two, items: [] }), post('/compare', { commit: two, items: [] })]), [200, 200]);
  assert.equal(await post('/select', { commit: bad }), 409);
  for (const name of ['openPolicy', 'buildPolicy', 'decide']) assert.equal(held.at(-1)[name], initial[name], name);
  assert.equal(await post('/select', { commit: two }), 200);
  assert.notEqual(held.at(-1).openPolicy, initial.openPolicy);
  assert.equal(held.length, 2);
});

test('concurrent requests for one set build it once', async t => {
  let release;
  const { call, built } = await bench(t, { hold: new Promise(resolve => { release = resolve; }) });
  const both = Promise.all([call('/compare', { commit: two, items: [] }), call('/compare', { commit: two, items: [] })]);
  await new Promise(resolve => setTimeout(resolve, 50));
  release();
  assert.deepEqual((await both).map(row => row.status), [200, 200]);
  assert.equal(built.filter(path => path.endsWith(two)).length, 1);
});

test('an unchecked set and a second folder for a held commit are refused with a reason', async t => {
  const second = await mkdtemp(join(tmpdir(), 'aih-second-set-'));
  t.after(() => rm(second, { recursive: true, force: true }));
  const folders = [];
  for (const [name, commit] of [['active', one], ['again', two]]) {
    const directory = join(second, name);
    await mkdir(join(directory, 'public'), { recursive: true });
    await writeFile(join(directory, 'public', 'catalog.json'), JSON.stringify({ data: { repository: 'https://example.invalid/catalog', commit } }));
    folders.push(directory);
  }
  const { call } = await bench(t, { extra: [], verify: async path => path.endsWith(bad) ? { status: 'differs', reason: 'changed data/fw/content.json' } : { status: 'verified', checked: { commit: two } } });
  const { body } = await call('');
  assert.deepEqual(body.sets.map(row => row.commit), [one, two]);
  assert.deepEqual(body.refused, [{ commit: bad, reason: 'changed data/fw/content.json' }]);
  assert.equal((await call('/select', { commit: bad })).status, 404);
  const sets = await createCatalogSets({ directories: [folders[0], folders[1], folders[1]], verify: async () => ({ status: 'verified', checked: { commit: two } }),
    build: async () => ({ identities: { published: published(one) }, close() {} }) });
  const server = createServer((request, response) => sets.handle(request, response, new URL(request.url, 'http://x').pathname));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const list = await fetch('http://127.0.0.1:' + server.address().port + '/api/catalog-sets').then(response => response.json());
  assert.deepEqual([list.sets.map(row => row.commit), list.refused.map(row => row.commit)], [[one, two], [one, two]]);
});

test('a member opens only the set the published policy names', async t => {
  let role = 'enterprise', pins = [{ repository: 'https://example.invalid/catalog', commit: two }];
  const { call, sets } = await bench(t, { authority: { managed: true, role: () => role, policyPins: async () => { if (!pins) throw Error('unreadable'); return pins; } } });
  assert.deepEqual((await call('')).body.policy, { status: 'held', commit: two, active: false });
  assert.equal((await call('/select', { commit: one })).status, 403);
  assert.equal((await call('/select', { commit: two })).status, 200);
  assert.equal((await call('')).body.policy.active, true);
  assert.equal((await call('/select', { commit: one })).status, 403);
  pins = [{ repository: 'https://example.invalid/other', commit: two }];
  assert.equal((await call('/select', { commit: two })).status, 403, 'The repository must match too.');
  assert.deepEqual((await call('')).body.policy, { status: 'not-held' });
  pins = null;
  assert.equal((await call('/select', { commit: two })).status, 403, 'An unreadable policy opens nothing.');
  role = 'admin';
  assert.equal((await call('/select', { commit: one })).status, 200);
  assert.equal(sets.current().identities.published.catalogPin.commit, one);
});

test('a version change saves the draft first, or changes nothing', async () => {
  const { commitVersionChange } = await import('../../src/approved/catalog-sets.js');
  const run = async (saves, opens) => {
    const log = [];
    await commitVersionChange({ save: () => { log.push('save'); return saves; }, restore: () => log.push('restore'),
      select: async () => { log.push('select'); if (!opens) throw Error('refused'); } }).catch(() => log.push('failed'));
    return log.join(' ');
  };
  assert.equal(await run(true, true), 'save select');
  assert.equal(await run(false, true), 'save restore failed');
  assert.equal(await run(true, false), 'save select restore failed');
});
