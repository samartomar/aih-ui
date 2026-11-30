// Prepared Catalog inputs against the Git commit they name, on an Individual and a managed host. The installed packages
// are contract-shaped stand-ins; the Workbench's own service files run unchanged in the consumer.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createApprovedAdapter } from '../server/approved.mjs';
import { serviceAssets } from '../server/assets.mjs';

const REPO = 'https://github.com/samartomar/aih-catalog', root = fileURLToPath(new URL('../../', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const commit = 'c'.repeat(40), unknown = 'f'.repeat(40);
const content = (id, text = '# Demo\n') => JSON.stringify({ framework: { id, name: id }, sources: [{ id: 'up', kind: 'git', repository: 'https://github.com/example/skills', commit: 'b'.repeat(40) }],
  items: [{ id: id + '.skill.demo', kind: 'skill', name: 'Demo', description: '', scanKey: 'git-sha1:' + 'a'.repeat(40), files: [{ sourceId: 'up', sourcePath: 'SKILL.md', sha256: sha(text) }] }] });
const original = { alpha: content('alpha'), beta: content('beta') };

async function consumerAt(folder) {
  const write = async (name, exports) => {
    const at = join(folder, 'node_modules', '@aihq', name);
    await mkdir(at, { recursive: true });
    const file = key => (key.slice(2).replace('/', '-') || 'index') + '.mjs';
    await writeFile(join(at, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '1.0.0', type: 'module', exports: Object.fromEntries(Object.keys(exports).map(key => [key, './' + file(key)])) }));
    for (const [key, text] of Object.entries(exports)) await writeFile(join(at, file(key)), text);
  };
  await write('catalog', {
    './reader': `export const aihContent = { content: { framework: { id: 'aih', name: 'AIH' }, sources: [], items: [] }, files: [] };
      export const readContent = bytes => ({ status: 'ok', content: JSON.parse(Buffer.from(bytes).toString('utf8')) });
      export const listItems = content => content.items;
      export const derive = item => ({ sourceIds: item.files.map(file => file.sourceId), packagePath: [], size: 0 });
      export const availability = () => ({ available: true });
      export const readToolProfile = () => ({ status: 'ok', profile: { id: 'claude-code', name: 'Claude Code', version: 1 } });
      export const planInstall = (ids, documents, profiles, options) => ({ status: 'ok', data: options.data, plan: ids.map(item => ({ op: 'write', root: 'project', item })) });
      export const planRecipe = planInstall, readRecipe = () => ({ status: 'invalid' }), readQualification = readRecipe, renderStep = readRecipe;`,
    './contracts': "export const toolProfiles = { 'claude-code': '{}' }; export const formats = {};",
    // The clone holds one commit. `fetchSource` answers only for it, as Git does.
    './node': `import { readFile } from 'node:fs/promises';
      export async function fetchSource({ repository, ref, subpath }, { fromUser }) {
        globalThis.__catalogFetches = (globalThis.__catalogFetches ?? 0) + 1;
        if (!repository.startsWith('file:') || fromUser !== true || subpath !== 'data') throw Error('Unexpected source');
        const clone = JSON.parse(await readFile(new URL('clone.json', repository + '/'), 'utf8'));
        if (ref !== clone.commit && !clone.answersAny) return { status: 'refused', reason: 'fetch-failed' };
        return { status: 'ok', source: { kind: 'git', repository, commit: clone.commit, subpath },
          files: Object.entries(clone.files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })) };
      }`,
  });
  await write('core', { '.': 'export const resolveStateLocation = () => ({ status: "ok", root: "/nowhere" }), prepare = async () => ({}), apply = prepare, checkFiles = prepare, list = async () => ({ status: "ok", observation: "complete", entries: [] });',
    './contracts': `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } }; export const validateOrganizationPolicy = value => ({ status: 'ok', value });
      export const deriveChangeIdentity = () => ({ status: 'ok', changeIdentity: 'x' }), previewAdmission = () => ({ status: 'ok', value: { admitted: true } });`,
    './harness': 'export const selectTool = id => ({ status: "ok", tool: { id, surface: "cli" } }), listTools = () => ({ tools: [{ id: "claude-code" }] });' });
  await write('scan', { './read': 'export const readSummary = () => ({ status: "invalid" });', './contracts': 'export const formats = {};' });
  for (const { from, to } of serviceAssets(root)) {
    await mkdir(dirname(join(folder, to)), { recursive: true });
    await copyFile(join(root, from), join(folder, to));
  }
  return folder;
}

async function fixture(t, { documents = original, pin = commit, answersAny = false } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'aih-verify-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  const consumer = await consumerAt(join(folder, 'consumer'));
  const clone = join(folder, 'clone'), directory = join(folder, 'inputs');
  await mkdir(clone);
  await writeFile(join(clone, 'clone.json'), JSON.stringify({ commit, answersAny, files: { 'alpha/content.json': original.alpha, 'beta/content.json': original.beta, 'alpha/authored/notes.md': 'x' } }));
  await mkdir(join(directory, 'public'), { recursive: true });
  const write = changed => writeFile(join(directory, 'public', 'catalog.json'), JSON.stringify({ data: { repository: REPO, commit: pin,
    files: Object.entries(changed).map(([id, text]) => ({ path: 'data/' + id + '/content.json', sha256: sha(text) })) }, documents: Object.values(changed) }));
  await write(documents);
  process.env.AIH_APPROVED_CATALOG_CLONE = clone;
  t.after(() => { delete process.env.AIH_APPROVED_CATALOG_CLONE; });
  return { consumer, directory, write, project: folder };
}

async function open(t, setup, managed) {
  let handlers;
  const enterpriseGithub = managed ? { hasDestination: true, setPolicyHandlers: value => { handlers = value; },
    async readPolicy() { const text = JSON.stringify(policy); return { status: 'ready', text, selection: await handlers.openPolicy(JSON.parse(text)), source: { commitSha: 'p' } }; } } : undefined;
  const policy = { schema: 'urn:aihq:core:organization:0.1.0', id: 'org', sources: { published: [{ repository: REPO, commit }] }, entries: [] };
  const adapter = await createApprovedAdapter(setup.consumer, { enterpriseGithub, summary: { packages: [{ name: 'core', version: '1.0.0' }, { name: 'catalog', version: '1.0.0' }, { name: 'scan', version: '1.0.0' }] },
    project: setup.project, inputs: { directory: setup.directory, env: { AIH_APPROVED_CATALOG_INPUTS: setup.directory, AIH_APPROVED_TOOL_CONSUMER: setup.directory } } });
  adapter.activate();
  const server = createServer((request, response) => adapter.handle(request, response, new URL(request.url, 'http://x').pathname));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { adapter.close(); server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port, session = randomUUID();
  const call = (path, body) => fetch(origin + path, body && { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json', 'x-aih-client': session } }).then(response => response.json());
  return { adapter, project: setup.project, call, handlers: () => handlers, policy, catalog: await call('/api/authoring-catalog') };
}

const changedText = content('alpha', '# Demo changed\n');
const cases = {
  'one changed skill byte with recomputed digests': [{ documents: { ...original, alpha: changedText } }, /changed data\/alpha\/content\.json/],
  'an extra document': [{ documents: { ...original, gamma: content('gamma') } }, /extra data\/gamma\/content\.json/],
  'a missing document': [{ documents: { alpha: original.alpha } }, /missing data\/beta\/content\.json/],
  'a commit the repository does not hold': [{ pin: unknown }, /could not be read/],
  'a commit the repository answers with another commit': [{ pin: unknown, answersAny: true }, /could not be read/],
};
for (const [name, [options, reason]] of Object.entries(cases)) {
  test(name + ' is refused on an Individual host: plans carry no data pin and the page says so', async t => {
    const host = await open(t, await fixture(t, options), false);
    assert.equal(host.catalog.catalogPin, undefined);
    assert.ok(host.catalog.problems.some(text => reason.test(text) && /carry no Catalog data pin/.test(text)), JSON.stringify(host.catalog.problems));
    assert.notEqual(host.catalog.verification.status, 'verified');
    assert.equal(host.catalog.verification.checked, undefined, 'Nothing is named as checked.');
    const plan = await host.call('/api/approved-catalog-plan?' + new URLSearchParams({ client: 'claude-code', item: host.catalog.items.find(item => item.itemId === 'alpha.skill.demo').id }));
    assert.deepEqual([plan.status, plan.source, plan.pins.catalog, plan.plan.data], ['ok', null, null, null]);
  });
  test(name + ' is refused on a managed host: no policy match, no Prepare, no publication', async t => {
    const host = await open(t, await fixture(t, options), true);
    assert.equal(host.catalog.catalogPin, undefined);
    const policy = { ...host.policy, sources: { published: [{ repository: REPO, commit: options.pin ?? commit }] } };
    await assert.rejects(host.handlers().openPolicy(policy), error => error.policyState === 'inputs-unavailable' && reason.test(error.message));
    const item = host.catalog.items.find(entry => entry.itemId === 'alpha.skill.demo').id;
    const prepared = await host.call('/api/approved-enterprise-prepare', { items: [item], files: [], client: 'claude-code', binding: host.project, source: {} });
    assert.equal(prepared.status, 'unavailable');
    assert.match(prepared.reason, reason);
    await assert.rejects(host.handlers().buildPolicy({ format: 'aih-workbench-team-selection/1', organization: 'Org', source: '', clients: ['claude-code'], items: [item], files: [],
      versions: { core: '1.0.0', catalog: '1.0.0', scan: '1.0.0' } }), reason);
  });
}

test('checked inputs keep their pin and name what was checked', async t => {
  const setup = await fixture(t), host = await open(t, setup, true);
  assert.deepEqual(host.catalog.catalogPin, { repository: REPO, commit });
  assert.deepEqual(host.catalog.verification, { status: 'verified', declared: { repository: REPO, commit }, source: 'local-clone',
    checked: { repository: REPO, commit, documents: 2, source: 'local-clone' } });
  assert.equal((await host.handlers().openPolicy(host.policy)).catalogPin.commit, commit);
});

test('the planner, every service call and policy matching keep the one checked snapshot when the folder changes later', async t => {
  const setup = await fixture(t), host = await open(t, setup, false);
  await setup.write({ ...original, alpha: changedText });
  const item = host.catalog.items.find(entry => entry.itemId === 'alpha.skill.demo').id;
  const plan = await host.call('/api/approved-catalog-plan?' + new URLSearchParams({ client: 'claude-code', item }));
  assert.equal(plan.pins.catalog.commit, commit);
  assert.deepEqual(plan.pins.sources.map(row => row.sha256), [sha(original.alpha)], 'A service call in its own process read the checked documents.');
});

test('a second host in one process reuses the commit it read and still compares its own folder', async t => {
  const setup = await fixture(t);
  globalThis.__catalogFetches = 0;
  const first = await open(t, setup, false);
  await setup.write({ ...original, alpha: changedText });
  const second = await open(t, setup, false);
  assert.equal(globalThis.__catalogFetches, 1);
  assert.deepEqual([first.catalog.verification.status, second.catalog.verification.status], ['verified', 'differs']);
});
