import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMachineTrust } from '../server/machine-trust.mjs';
import { projectNativeObservation } from '../server/project-native.mjs';

const publicCa = await readFile(new URL('../consumer/fixtures/readiness-ca.pem', import.meta.url), 'utf8');
const session = '00000000-0000-4000-8000-000000000001';
// Every repair Core publishes, with each of its targets, and what the win32 review of each holds.
const repairs = [{ id: 'node-npm-ca', targets: ['node', 'npm'] }, { id: 'node-os-trust', targets: ['node'] },
  { id: 'user-tools-ca', targets: ['git', 'pip', 'python', 'cargo', 'conda'] }, { id: 'jvm-ca', targets: ['gradle', 'maven'] }];
const setx = new Set(['node-npm-ca/node', 'node-os-trust/node', 'user-tools-ca/python']);

// A stand-in Core that records every call. `apply`, or a program it would start, is a failure of these tests.
async function fixture(t, { stuck = false } = {}) {
  const consumer = await mkdtemp(join(tmpdir(), 'aih-machine-trust-test-'));
  t.after(() => rm(consumer, { recursive: true, force: true }));
  const root = join(consumer, 'node_modules', '@aihq', 'core');
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@aihq/core', version: '0.0.0-test', type: 'module',
    exports: { '.': './dist/index.mjs', './harness': './dist/harness.mjs', './contracts': './dist/contracts.mjs', './harness/runtime': './dist/runtime.mjs' } }));
  await writeFile(join(root, 'dist/harness.mjs'), `export const repairIndex = ${JSON.stringify(repairs)};`);
  await writeFile(join(root, 'dist/contracts.mjs'), `export const getGuidance = ({ kind, repair }) => ({ items: [{ summary: 'Guidance for ' + kind + ' ' + repair.id }] });`);
  await writeFile(join(root, 'dist/runtime.mjs'), `export const observeClaudePlugins = async () => { globalThis.__machine.calls.push(['observe']); return { status: 'observed', plugins: [] }; };`);
  globalThis.__machine = { calls: [], setx: [...setx], stuck, files: [] };
  await writeFile(join(root, 'dist/index.mjs'), `
import { readFileSync } from 'node:fs';
const state = globalThis.__machine;
const write = { step: 0, op: 'file.write', effect: 'create-file', root: 'user', path: '.aih/ca.pem', sentence: 'Writes', cantPromise: null };
const run = { step: 1, op: 'process.run', effect: 'opaque-process', root: 'user', sentence: 'Runs setx.exe', cantPromise: 'x' };
export async function prepare(request) {
  state.calls.push(['prepare', request]);
  const file = request.sources?.supplied?.[0]?.file;
  if (file) { readFileSync(file); state.files.push(file); }
  if (state.stuck) throw new Error('stuck');
  const steps = state.setx.includes(request.repair + '/' + request.targets?.[0]) ? [write, run] : [write];
  return { status: 'ready', handle: {}, review: { request: 'repair', scope: 'user', reviewDigest: 'a'.repeat(64), steps, environment: { repair: request.repair } } };
}
export async function apply() { state.calls.push(['apply']); return { status: 'ok', completion: 'complete' }; }
export async function prepareRemoval(request) { state.calls.push(['prepareRemoval', request]);
  return { status: 'ok', handle: {}, entries: [{ managementId: request.removals[0].managementId, disposition: 'prepared' }], review: { request: 'removal', scope: 'user', reviewDigest: 'b'.repeat(64), steps: [write] } }; }
export async function list() { return { status: 'ok', observation: 'complete', entries: [] }; }
export async function verifyMacosSession() { state.calls.push(['verify']); return { status: 'incomplete' }; }
`);
  return { consumer, state: globalThis.__machine };
}
const gone = async path => { await assert.rejects(readFile(path), { code: 'ENOENT' }); await assert.rejects(readdir(join(path, '..')), { code: 'ENOENT' }); };

for (const [host, managed] of [['a personal host', false], ['a managed host', true]]) for (const { id, targets } of repairs) for (const target of targets) {
  test(`${host}: ${id} for ${target} is shown and can never be applied`, async t => {
    const { consumer, state } = await fixture(t);
    const machine = createMachineTrust({ consumer, managed: () => managed });
    for (const route of ['file', 'native']) {
      const shown = await machine.run({ action: 'prepare-repair', repair: id, target, route, certificate: publicCa }, session);
      assert.equal(shown.status, 'ready', JSON.stringify(shown));
      assert.equal(shown.id, undefined, 'no review id');
      assert.equal(shown.applyRefused.code, 'REVIEW_ONLY');
      assert.equal(shown.applyRefused.reach, setx.has(id + '/' + target) ? 'program' : 'user');
      assert.match(shown.guidance[0].summary, new RegExp('Guidance for prepare ' + id));
      assert.equal(shown.review.steps.length, setx.has(id + '/' + target) ? 2 : 1, 'every step is still shown');
      for (const role of ['admin', 'enterprise', 'individual', undefined]) {
        const answer = await machine.run({ action: 'apply', id: shown.id, reviewDigest: shown.review.reviewDigest, confirmed: true, role }, session);
        assert.equal(answer.status, 'refused');
        assert.equal(answer.code, 'REVIEW_ONLY');
      }
    }
    assert.ok(!state.calls.some(([name]) => name === 'apply'));
    assert.equal(state.files.length, 1);
    await gone(state.files[0]);
  });
}

for (const managed of [false, true]) {
  test('removal and certificate export are shown and can never be applied, managed ' + managed, async t => {
    const { consumer, state } = await fixture(t);
    const machine = createMachineTrust({ consumer, managed: () => managed });
    for (const input of [{ action: 'prepare-removal', managementId: 'node-npm-ca' }, { action: 'prepare-removal', managementId: 'ca-export-' + 'c'.repeat(64) },
      { action: 'prepare-export', format: 'pem', certificate: publicCa }, { action: 'prepare-export', format: 'pkcs7-der', output: 'exports/a.p7b' },
      { action: 'prepare-session', repair: 'node-npm-ca', target: 'node', context: 'terminal', certificate: publicCa }]) {
      const shown = await machine.run(input, session);
      assert.equal(shown.id, undefined, JSON.stringify(shown));
      assert.equal(shown.applyRefused.code, 'REVIEW_ONLY', input.action);
      assert.equal((await machine.run({ action: 'apply', reviewDigest: shown.review.reviewDigest, confirmed: true }, session)).status, 'refused');
    }
    assert.ok(!state.calls.some(([name]) => name === 'apply'));
    for (const file of state.files) await gone(file);
  });
}

test('the administrator refusal comes from the session, never from the request', async t => {
  const { consumer, state } = await fixture(t);
  const machine = createMachineTrust({ consumer });
  const apply = { action: 'apply', confirmed: true };
  assert.equal((await machine.run({ ...apply, role: 'individual' }, session, 'admin')).code, 'ADMIN_ROUTE');
  assert.equal((await machine.run({ ...apply, role: 'admin' }, session, 'enterprise')).code, 'REVIEW_ONLY');
  assert.equal((await machine.run({ ...apply, role: 'admin' }, session)).code, 'REVIEW_ONLY');
  assert.deepEqual(state.calls, []);
});

test('a staged certificate is removed when Core cannot review it', async t => {
  const { consumer, state } = await fixture(t, { stuck: true });
  const machine = createMachineTrust({ consumer });
  assert.equal((await machine.run({ action: 'prepare-repair', repair: 'jvm-ca', target: 'maven', route: 'file', certificate: publicCa }, session)).status, 'failed');
  assert.equal(state.files.length, 1);
  await gone(state.files[0]);
});

test('bad input never reaches Core', async t => {
  const { consumer, state } = await fixture(t);
  const machine = createMachineTrust({ consumer });
  const run = (input, id = session) => machine.run(input, id);
  assert.equal((await run({ action: 'prepare-repair', repair: 'jvm-ca', target: 'npm', route: 'file' })).status, 'invalid');
  assert.equal((await run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: 'not a certificate' })).code, 'CERTIFICATE_INPUT_INVALID');
  for (const input of [{ format: 'zip' }, { format: 'pem', output: '../escape.pem' }, { format: 'pem', output: 'C:/escape.pem' }]) {
    assert.equal((await run({ action: 'prepare-export', ...input })).status, 'invalid');
  }
  assert.equal((await run({ action: 'prepare-removal', managementId: 'not-published' })).status, 'invalid');
  assert.equal((await run({ action: 'prepare-repair' }, 'not-a-session')).status, 'invalid');
  assert.equal((await run({ action: 'delete-everything' })).status, 'invalid');
  assert.deepEqual(state.calls, []);
});

test('a managed host refuses session verification before Core runs', async t => {
  const { consumer, state } = await fixture(t);
  const verify = { action: 'verify-session', managementId: 'node-npm-ca' };
  assert.equal((await createMachineTrust({ consumer, managed: () => true }).run(verify, session)).code, 'MANAGED_HOST');
  assert.deepEqual(state.calls, []);
  assert.equal((await createMachineTrust({ consumer }).run(verify, session)).status, 'incomplete');
});

test('native observation starts no client unless the operator allows it', async t => {
  const { consumer, state } = await fixture(t);
  const before = process.env.AIH_CLIENT_PROBES;
  t.after(() => { if (before === undefined) delete process.env.AIH_CLIENT_PROBES; else process.env.AIH_CLIENT_PROBES = before; });
  const core = { list: async () => ({ status: 'ok', observation: 'complete', entries: [] }) };
  const observe = () => projectNativeObservation({ consumer, core, inventoryProject: consumer, client: 'claude-code',
    harness: { nativeClientDefinitions: [{ id: 'd', client: 'claude-code', state: 'candidate' }] } });
  for (const value of [undefined, '', '0', 'true']) {
    if (value === undefined) delete process.env.AIH_CLIENT_PROBES; else process.env.AIH_CLIENT_PROBES = value;
    const answer = await observe();
    assert.equal(answer.code, 'CLIENT_PROBES_OFF');
    assert.equal(answer.definitions.length, 1, 'published definitions are still listed');
  }
  assert.deepEqual(state.calls, []);
  process.env.AIH_CLIENT_PROBES = '1';
  assert.equal((await observe()).status, 'observed');
});

test('the browser-chosen version comparison checks the operator setting before it asks Core', async () => {
  const { clientProbesAllowed, clientProbesOff } = await import('../service/client-probes.mjs');
  assert.equal(clientProbesAllowed({}), false);
  assert.equal(clientProbesAllowed({ AIH_CLIENT_PROBES: '1' }), true);
  assert.equal(clientProbesOff.code, 'CLIENT_PROBES_OFF');
  // The service module needs installed packages, so its order is read here: the setting comes before any inspection.
  const source = await readFile(new URL('../service/machine-inspection.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export async function inspectAgainstProfile'));
  assert.ok(body.indexOf('clientProbesAllowed()') > 0 && body.indexOf('clientProbesAllowed()') < body.indexOf('core.inspect({'));
});
