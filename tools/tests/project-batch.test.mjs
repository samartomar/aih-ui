import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProjectBatch } from '../server/project-batch.mjs';
import { affectedScope, catalogControls, checkedRecipe, ordinaryInputsChanged } from '../server/project-request.mjs';
import { catalogInstallReason, verifiedCatalogFiles } from '../workbench/catalog-install.mjs';

const session = 'session';
async function setup(t, outcome = () => ({ status: 'applied' })) {
  const project = await mkdtemp(join(tmpdir(), 'aih-project-batch-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const folder of ['a', 'b', 'a/inner']) await mkdir(join(project, folder), { recursive: true });
  const calls = [];
  const batch = createProjectBatch({ project, managed: false, item: id => id === 'item' ? { id } : undefined,
    createApi: folder => ({
      prepare: async request => {
        calls.push(['prepare', request.binding === folder, request.scope]);
        return { status: 'ready', id: folder, review: { request: 'plan', scope: 'project', steps: [{ step: 0, op: 'write', managementId: 'a', sentence: '', cantPromise: null, effect: 'create-file', root: 'project', path: 'a.md' }], reviewDigest: 'digest', conflicts: [] } };
      },
      apply: async request => {
        calls.push(['apply', request.reviewDigest]);
        return outcome(folder);
      },
    }) });
  return { batch, calls, project };
}
const request = { items: ['item'], client: 'codex', session };
const approve = prepared => prepared.targets.map(({ path }) => ({ path, reviewDigest: 'digest' }));

test('each project keeps its own review and result', async t => {
  const { batch, calls } = await setup(t);
  const prepared = await batch.prepare({ ...request, targets: ['a', 'b'] });
  assert.equal(prepared.status, 'ready');
  assert.deepEqual(calls, [['prepare', true, 'project'], ['prepare', true, 'project']]);
  const binding = { id: prepared.id, session, confirmed: true, approved: approve(prepared) };
  assert.equal((await batch.apply({ ...binding, session: 'other' })).status, 'unavailable');
  assert.equal((await batch.apply({ ...binding, confirmed: 'yes' })).status, 'unavailable');
  assert.equal((await batch.apply({ ...binding, approved: [{ path: 'elsewhere' }] })).status, 'unavailable');
  assert.equal((await batch.apply(binding)).applied, 2);
  assert.equal((await batch.apply(binding)).status, 'unavailable');
});

test('a batch refuses overlapping folders and folders outside the project', async t => {
  const { batch, calls } = await setup(t);
  const codes = async targets => (await batch.prepare({ ...request, targets })).conflicts?.map(entry => entry.code);
  assert.deepEqual(await codes(['a', 'a/inner']), ['nested-target']);
  assert.deepEqual(await codes(['a', './a']), ['duplicate-target']);
  assert.equal(await codes(['a', '..']), undefined);
  assert.equal(await codes(['a', 'missing']), undefined);
  assert.equal(await codes(['a']), undefined);
  assert.equal((await batch.prepare({ ...request, targets: ['a', 'b'], items: ['unknown'] })).status, 'unavailable');
  assert.equal((await batch.prepare({ ...request, targets: ['a', 'b'], scope: 'machine' })).status, 'unavailable');
  assert.deepEqual(calls, []);
});

test('a failure stops the later projects unless the person chose to continue', async t => {
  const { batch } = await setup(t, folder => ({ status: folder.endsWith('a') ? 'rejected' : 'applied' }));
  for (const [continuation, expected] of [['stop', ['rejected', 'not-attempted']], ['independent', ['rejected', 'applied']]]) {
    const prepared = await batch.prepare({ ...request, targets: ['a', 'b'] });
    const result = await batch.apply({ id: prepared.id, session, confirmed: true, approved: approve(prepared), continuation });
    assert.deepEqual(result.outcomes.map(entry => entry.status), expected);
  }
});

test('an unapproved project is never applied, and a cancelled batch cannot run', async t => {
  const { batch, calls } = await setup(t);
  let prepared = await batch.prepare({ ...request, targets: ['a', 'b'] });
  const result = await batch.apply({ id: prepared.id, session, confirmed: true, approved: approve(prepared).slice(0, 1) });
  assert.deepEqual(result.outcomes.map(entry => entry.status), ['applied', 'not-approved']);
  assert.equal(calls.filter(([name]) => name === 'apply').length, 1);
  prepared = await batch.prepare({ ...request, targets: ['a', 'b'] });
  assert.equal((await batch.cancel({ id: prepared.id, session })).status, 'cancelled');
  assert.equal((await batch.apply({ id: prepared.id, session, confirmed: true, approved: approve(prepared) })).status, 'unavailable');
});

test('recipe documents from the browser are bounded and name an exact source', () => {
  const encode = text => Buffer.from(text).toString('base64');
  const valid = { plugin: encode('{}'), recipe: encode('{}'), source: { repository: 'https://example.test/recipes', commit: 'a'.repeat(40) } };
  assert.equal(checkedRecipe(valid).proof, false);
  assert.equal(checkedRecipe({ ...valid, proof: true }).proof, true);
  for (const change of [{ plugin: '' }, { recipe: '***' }, { recipe: encode('x'.repeat(385 * 1024)) }, { source: { ...valid.source, commit: 'main' } },
    { source: { ...valid.source, repository: 'https://user:key@example.test/recipes' } }, { source: { ...valid.source, repository: 'file:///recipes' } },
    { choices: [] }, { choices: { group: [1] } }, { plugin: Buffer.from([0xff, 0xfe]).toString('base64') }]) {
    assert.equal(checkedRecipe({ ...valid, ...change }), null);
  }
});

test('only a real difference in the ordinary values makes a review stale', () => {
  const reviewed = { inputs: { one: { a: 'x', b: 'y' } } };
  assert.equal(ordinaryInputsChanged(reviewed, undefined), false);
  assert.equal(ordinaryInputsChanged(reviewed, { one: { b: 'y', a: 'x' } }), false);
  assert.equal(ordinaryInputsChanged(reviewed, { one: { a: 'x', b: 'z' } }), true);
  assert.equal(ordinaryInputsChanged(reviewed, {}), true);
  assert.equal(ordinaryInputsChanged({}, {}), false);
});

test('a user-scope review names the account folder and the projects that already share it', async () => {
  const core = { list: async () => ({ status: 'ok', observation: 'complete', entries: [
    { managementId: 'shared', claims: [{ cli: 'codex', project: '/other' }] }, { managementId: 'unrelated', claims: [{ cli: 'codex', project: '/third' }] }] }) };
  const result = await affectedScope(core, { scope: 'user', project: '/work', review: { steps: [{ managementId: 'shared' }] } });
  assert.deepEqual(result.existingClaims, [{ managementId: 'shared', cli: 'codex', project: '/other' }]);
  assert.equal(result.claimedFor, '/work');
  assert.equal((await affectedScope({ list: async () => { throw Error(); } }, { scope: 'user', project: '/work' })).inventory, 'unavailable');
  assert.equal((await affectedScope(core, { scope: 'project', project: '/work' })).root, '/work');
});

test('the renderer receives every document except Catalog’s own', () => {
  const controls = catalogControls({ renderStep: (step, contents) => contents.map(content => content.framework.id) }, '1');
  assert.deepEqual(controls.renderStep({}, [{ framework: { id: 'aih' } }, { framework: { id: 'other' } }], [], []), ['other']);
});

test('plan files come only from exact prepared, packaged or pinned bytes at the reviewed scope', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aih-plan-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('packaged');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const from = { sourceId: 'aih', sourcePath: 'agents/one.md', sha256 };
  const parts = { plan: { status: 'ok', plan: [{ op: 'write', root: 'project', from }] }, contents: [] };
  const authored = [{ ...from, bytes }];
  assert.ok(catalogInstallReason(parts));
  assert.equal(catalogInstallReason(parts, { authored }), null);
  assert.ok(catalogInstallReason(parts, { authored, scope: 'user' }));
  assert.ok(catalogInstallReason(parts, { authored: [{ ...from, bytes: Buffer.from('changed') }] }));
  assert.deepEqual((await verifiedCatalogFiles(parts, { root, authored, allowNetwork: false })).map(file => file.sha256), [sha256]);
  const mcp = { plan: { status: 'ok', plan: [{ op: 'merge', root: 'project', item: 'server' }] }, contents: [
    { sources: [], items: [{ id: 'server', kind: 'mcp', files: [{ sourceId: 'generated', sourcePath: 'server.json', sha256 }] }] }] };
  await assert.rejects(verifiedCatalogFiles(mcp, { root, allowNetwork: false }), /prepared materials/);
});
