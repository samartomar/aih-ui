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

async function bench(t) {
  const root = await mkdtemp(join(tmpdir(), 'aih-catalog-sets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = [];
  for (const commit of [two, bad]) {
    const directory = join(root, commit);
    await mkdir(join(directory, 'public'), { recursive: true });
    await writeFile(join(directory, 'public', 'catalog.json'), JSON.stringify({ data: { repository: 'https://example.invalid/catalog', commit } }));
    directories.push(directory);
  }
  const closed = [], activated = [], environments = [];
  const sets = await createCatalogSets({ directories, packages: [{ name: 'core', version: '1' }],
    service: async (request, env) => { environments.push(env); return { ok: true, evidence: request.items.map(row => ({ item: row.id, status: 'read', scanKey: row.scanKey, summarySha256: row.scanKey })) }; },
    build: async inputs => {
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
  return { sets, call, closed, activated, environments };
}

test('selecting a set replaces the whole adapter and closes the reviews of the earlier one', async t => {
  const { sets, call, closed, activated } = await bench(t);
  assert.equal(sets.current().identities.published.catalogPin.commit, one);
  assert.equal((await call('/select', { commit: two })).status, 200);
  assert.equal(sets.current().identities.published.catalogPin.commit, two);
  assert.deepEqual([closed, activated], [[one], [two]]);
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
