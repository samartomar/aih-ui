import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInstalledMaintenance, createInstalledStore } from '../server/installed-maintenance.mjs';

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'aih-installed-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('a store that cannot be read refuses and keeps its bytes', async t => {
  for (const text of ['{ not json', JSON.stringify({ format: 'aih-workbench-installed-state/2', projects: {} }), JSON.stringify({ format: 'aih-workbench-installed-state/1', projects: [] }), 'null']) {
    const root = await folder(t), file = join(root, 'installed-state.json');
    await writeFile(file, text);
    const store = createInstalledStore(root);
    await assert.rejects(store.project('/p'), { code: 'STORE_UNREADABLE' });
    await assert.rejects(store.update('/p', state => state), { code: 'STORE_UNREADABLE' });
    assert.equal(await readFile(file, 'utf8'), text);
  }
  // A read error that is not "no such file", here a folder in its place.
  const root = await folder(t);
  await mkdir(join(root, 'installed-state.json'));
  await assert.rejects(createInstalledStore(root).update('/p', state => state), { code: 'STORE_UNREADABLE' });
});

test('two stores over one file keep every record', async t => {
  const root = await folder(t), stores = [createInstalledStore(root), createInstalledStore(root)];
  await Promise.all(Array.from({ length: 12 }, (_, index) => stores[index % 2].update('/p', state => { state.decisions.push({ id: index }); return state; })));
  assert.equal((await stores[0].project('/p')).decisions.length, 12);
});

test('a change source that cannot be read now is unknown, and one that is gone or no longer declares the change is stale', async t => {
  const root = await folder(t);
  const core = join(root, 'node_modules/@aihq/core');
  await mkdir(core, { recursive: true });
  await writeFile(join(core, 'package.json'), JSON.stringify({ name: '@aihq/core', version: '1.0.0', type: 'module', exports: { '.': './index.mjs', './contracts': './contracts.mjs' } }));
  await writeFile(join(core, 'index.mjs'), `export const list = async () => ({ status: 'ok', observation: 'complete', entries: [{ managementId: 'one', change: { identity: 'a' }, members: [], installState: 'complete' }] });
    export const resolveStateLocation = () => ({ status: 'ok', root: ${JSON.stringify(join(root, 'state'))} });`);
  await writeFile(join(core, 'contracts.mjs'), `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } };`);
  const project = join(root, 'project');
  await mkdir(project);
  const store = createInstalledStore(root);
  await store.update(project, state => { state.sources.one = { path: 'changes' }; return state; });
  const stateFor = async read => (await createInstalledMaintenance({ consumer: root, project, store, changes: { read: async () => read } }).overview({ binding: project })).installed[0].update.state;
  assert.equal(await stateFor({ status: 'unavailable', reason: 'A different project operation is in progress.' }), 'unknown');
  assert.equal(await stateFor({ status: 'unavailable', reason: 'The source holds too many files.' }), 'unknown');
  assert.equal(await stateFor({ status: 'invalid' }), 'unknown');
  assert.equal(await stateFor({ status: 'unavailable', missing: true }), 'stale');
  assert.equal(await stateFor({ status: 'no-declaration' }), 'stale');
  assert.equal(await stateFor({ status: 'read', changes: [{ managementId: 'other', identity: 'a' }] }), 'stale');
  assert.equal(await stateFor({ status: 'read', changes: [{ managementId: 'one', identity: 'a' }] }), 'current');
  await writeFile(join(root, 'installed-state.json'), 'broken');
  const refused = await createInstalledMaintenance({ consumer: root, project, store }).decide({ binding: project, kind: 'update', managementId: 'one', decision: 'accepted' });
  assert.equal(refused.code, 'STORE_UNREADABLE');
  assert.equal(await readFile(join(root, 'installed-state.json'), 'utf8'), 'broken');
});
