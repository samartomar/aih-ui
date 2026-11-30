import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEnterpriseExecution } from '../server/enterprise-core-execution.mjs';
import { createApprovedPersonal } from '../server/approved-personal.mjs';
import { createInstalledChanges, changeScope } from '../server/installed-changes.mjs';

const session = '0'.repeat(36);
const policySource = { repository: 'o/r', baseBranch: 'main', path: 'p', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40) };

// The stand-in Core admits everything, so only the host's own permit rule can refuse.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'aih-recipe-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publish = async (name, files) => {
    const folder = join(root, 'node_modules', '@aihq', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '1.0.0', type: 'module',
      exports: Object.fromEntries(Object.keys(files).map(key => [key, './' + (key.slice(2) || 'index') + '.mjs'])) }));
    for (const [key, text] of Object.entries(files)) await writeFile(join(folder, (key.slice(2) || 'index') + '.mjs'), text);
  };
  await publish('core', {
    '.': `import { writeFile } from 'node:fs/promises';
      const seen = globalThis.__coreSeen = [];
      export const prepare = async (request, controls) => { seen.push({ call: 'prepare', controls }); return { status: 'ok', handle: request.target.project,
        review: { request: 'plan', reviewDigest: 'digest', scope: request.scope, steps: globalThis.__steps ?? [{ step: 0, op: 'write', managementId: 'a', sentence: '', cantPromise: null, effect: 'create-file', root: 'project', path: 'a.md' }], conflicts: [] }, entries: [] }; };
      export const prepareUpdate = prepare, prepareRemoval = prepare;
      export const apply = async (handle, approval, controls) => { seen.push({ call: 'apply', controls }); await writeFile(handle + '/applied.txt', 'x'); return { completion: 'complete', runId: 'run' }; };
      export const checkFiles = async () => ({ fileState: 'match' });
      export const list = async () => ({ status: 'ok', observation: 'complete', entries: [] });
      export const resolveStateLocation = () => ({ status: 'ok', root: ${JSON.stringify(join(root, 'state'))} });`,
    './contracts': `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } };
      export const validateChange = () => ({ status: 'ok' }); export const deriveChangeIdentity = async () => ({ status: 'ok', changeIdentity: 'sha256:x' });`,
    './harness': `export const selectTool = id => ({ status: 'ok', tool: { id, surface: 'cli' } });`,
  });
  await publish('catalog', { './reader': 'export const readRecipe = () => {}, planRecipe = () => {}, renderStep = () => {};' });
  const project = join(root, 'project');
  await mkdir(project);
  const plan = { status: 'ok', plan: [{ op: 'merge', root: 'project', item: 'one.skill.a' }] };
  const parts = { plan, contents: [], profiles: [], files: [] };
  const catalog = async () => ({ authored: [], catalog: { items: [{ id: 'one.skill.a', dependencies: ['one.mcp.b'] }, { id: 'one.mcp.b' }] },
    prepareSelection: () => ({ response: { plan }, requestParts: parts }),
    prepareRecipe: () => ({ response: { plan, members: { required: ['one.skill.a'], selected: [] } }, requestParts: parts }) });
  return { root, project, options: { consumer: root, catalog, sourceConsumer: root, project } };
}
const recipe = { plugin: '{}', recipe: '{}', source: { repository: 'https://example.test/r', commit: 'c'.repeat(40) }, choices: {}, proof: true };

test('a recipe cannot bypass policy admission on the managed host', async t => {
  const { project, options } = await fixture(t);
  let selection;
  const api = createEnterpriseExecution({ ...options, readPolicy: async () => ({ status: 'ready', text: '{}', source: policySource, selection }) });
  const base = { files: [], client: 'codex', binding: project, source: policySource, session };
  const both = { 'one.skill.a': ['codex'], 'one.mcp.b': ['codex'] };
  const refusals = [undefined, {}, { permittedClients: {} }, { permittedClients: { 'one.skill.a': ['codex'] } },
    { permittedClients: { 'one.mcp.b': ['codex'] } }, { permittedClients: { ...both, 'one.mcp.b': ['claude-code'] } }];
  for (selection of refusals) {
    const result = await api.prepare({ ...base, items: [], options: { recipe } });
    assert.equal(result.code, 'AUTHORITY_DENIED', JSON.stringify(selection));
    assert.equal(result.id, undefined);
  }
  // A browser selection is held to the same permits, so it is not a way around the recipe rule.
  selection = { permittedClients: {} };
  assert.equal((await api.prepare({ ...base, items: [{}] })).code, 'AUTHORITY_DENIED');
  selection = { permittedClients: both };
  const ready = await api.prepare({ ...base, items: [], options: { recipe } });
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.deepEqual(await readdir(project), []);
});

test('private values reach Core at Prepare and Apply, and a pending review and its answers keep none', async t => {
  const { project, options } = await fixture(t);
  const api = createApprovedPersonal(options);
  const privateInputs = { one: { KEY: 'fixture-private-value' } };
  const prepared = await api.prepare({ items: [{}], client: 'codex', binding: project, session, privateInputs });
  const before = globalThis.__coreSeen.find(row => row.call === 'prepare').controls;
  assert.deepEqual(before.privateInputs, privateInputs);
  assert.ok(!JSON.stringify(prepared).includes('fixture-private-value'));
  const applied = await api.apply({ id: prepared.id, reviewDigest: 'digest', session, confirmed: true });
  assert.equal(globalThis.__coreSeen.find(row => row.call === 'apply').controls.privateInputs, undefined, 'nothing was kept between the two');
  const again = await api.prepare({ items: [{}], client: 'codex', binding: project, session, privateInputs });
  const done = await api.apply({ id: again.id, reviewDigest: 'digest', session, confirmed: true, privateInputs });
  assert.deepEqual(globalThis.__coreSeen.filter(row => row.call === 'apply').at(-1).controls.privateInputs, privateInputs);
  assert.ok(!JSON.stringify([applied, done]).includes('fixture-private-value'));
});

test('an authored change that reaches the account is shown without an id and writes nothing', async t => {
  for (const [label, document, scope, steps] of [
    ['declared target', { targets: ['user'], operations: [] }, undefined, []],
    ['operation', { targets: ['project'], operations: [{ id: 'a', kind: 'file.write', scope: 'user', requires: [] }] }, undefined, []],
    ['request', { targets: ['project'], operations: [] }, 'user', []],
    ['reviewed effect', { targets: ['project'], operations: [] }, undefined, [{ step: 0, op: 'write', effect: 'create-file', root: 'user', path: 'a' }]],
    ['project', { targets: ['project'], operations: [] }, undefined, []],
  ]) {
    const { root, project } = await fixture(t);
    globalThis.__steps = steps.length ? steps : undefined;
    await mkdir(join(project, 'changes'));
    const change = JSON.stringify({ inputs: {}, materials: [], ...document });
    const manifest = JSON.stringify({ format: 'aih-workbench-changes/1', changes: [{ managementId: 'one', file: 'change.json' }] });
    await writeFile(join(project, 'changes/change.json'), change);
    await writeFile(join(project, 'changes/aih-changes.json'), manifest);
    const api = createInstalledChanges({ consumer: root, project });
    const read = await api.read({ path: 'changes', binding: project });
    const prepared = await api.prepare({ path: 'changes', binding: project, session, scope, expectedDigest: read.digest });
    const outcome = await api.apply({ id: prepared.id, reviewDigest: 'digest', session, confirmed: true });
    if (label === 'project') assert.equal(outcome.status, 'applied', JSON.stringify(outcome));
    else {
      assert.equal(prepared.id, undefined, label);
      assert.equal(prepared.status, 'review-only', label + JSON.stringify(prepared));
      assert.notEqual(outcome.status, 'applied', label);
      assert.ok(!(await readdir(project)).includes('applied.txt'), label);
    }
  }
  globalThis.__steps = undefined;
  assert.equal(changeScope('project', [], { scope: 'user' }), 'user');
});
