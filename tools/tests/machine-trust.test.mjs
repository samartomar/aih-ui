import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createMachineTrust } from '../server/machine-trust.mjs';
import { createReportAdapter } from '../server/report.mjs';
import { projectNativeObservation } from '../server/project-native.mjs';
import { button, labelled, page } from './page-stub.mjs';

const publicCa = await readFile(new URL('../consumer/fixtures/readiness-ca.pem', import.meta.url), 'utf8');
const session = '00000000-0000-4000-8000-000000000001';
// Every repair Core publishes, with each of its targets, and what the win32 review of each holds.
const repairs = [{ id: 'node-npm-ca', targets: ['node', 'npm'] }, { id: 'node-os-trust', targets: ['node'] },
  { id: 'user-tools-ca', targets: ['git', 'pip', 'python', 'cargo', 'conda'] }, { id: 'jvm-ca', targets: ['gradle', 'maven'] }];
const setx = new Set(['node-npm-ca/node', 'node-os-trust/node', 'user-tools-ca/python']);

// A stand-in Core that behaves as the installed one does: it stages generated material in the account home while it
// reviews, and removes it only when its process ends. Each call is logged to a file, because reviews run in their own process.
async function fixture(t, { mode = '' } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'aih-machine-trust-test-'));
  const consumer = join(base, 'consumer'), home = join(base, 'home'), project = join(base, 'project'), log = join(base, 'calls.log');
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  for (const [folder, name] of [[home, '.npmrc'], [project, 'notes.md']]) { await mkdir(folder, { recursive: true }); await writeFile(join(folder, name), 'mine\n'); }
  await cp(fileURLToPath(new URL('../service', import.meta.url)), join(consumer, 'service'), { recursive: true });
  const publish = async (name, files) => {
    const root = join(consumer, 'node_modules', '@aihq', name);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '0.0.0-test', type: 'module',
      exports: Object.fromEntries(Object.keys(files).map(key => [key, './' + (key.slice(2).replace('/', '-') || 'index') + '.mjs'])) }));
    for (const [key, text] of Object.entries(files)) await writeFile(join(root, (key.slice(2).replace('/', '-') || 'index') + '.mjs'), text);
  };
  await publish('catalog', { './node': 'export {};', './reader': 'export {};', './contracts': 'export {};' });
  await publish('scan', { './read': 'export {};' });
  await publish('core', {
    './harness': `export const repairIndex = ${JSON.stringify(repairs)};`,
    './contracts': `export const getGuidance = ({ kind, repair }) => ({ items: [{ summary: 'Guidance for ' + kind + ' ' + repair.id }] });`,
    './harness/runtime': `import { appendFileSync } from 'node:fs';
export const observeClaudePlugins = async () => { appendFileSync(process.env.AIH_TEST_LOG, JSON.stringify(['observe']) + '\\n'); return { status: 'observed', plugins: [] }; };`,
    '.': `
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const log = (...row) => appendFileSync(process.env.AIH_TEST_LOG, JSON.stringify(row) + '\\n');
const staged = new Set();
process.once('exit', () => { for (const directory of staged) { rmSync(join(directory, 'trust-material')); rmdirSync(directory); } });
const stage = () => { const directory = join(process.env.AIH_TEST_HOME, '.aih/core/work', randomUUID()); mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'trust-material'), 'generated'); staged.add(directory); };
const write = { step: 0, op: 'file.write', effect: 'create-file', root: 'user', path: '.aih/ca.pem', sentence: 'Writes', cantPromise: null };
const run = { step: 1, op: 'process.run', effect: 'opaque-process', root: 'user', sentence: 'Runs setx.exe', cantPromise: 'x' };
async function answer(name, request, controls, value) {
  stage();
  const file = request.sources?.supplied?.[0]?.file;
  if (file) readFileSync(file);
  log(name, { ...request, sources: undefined }, file ?? null, Boolean(controls?.signal), request.sources ?? null);
  if (process.env.AIH_TEST_MODE === 'slow') await new Promise(done => setTimeout(done, 400));
  if (process.env.AIH_TEST_MODE === 'fails') throw new Error('stuck');
  if (process.env.AIH_TEST_MODE === 'blocked') return { status: 'blocked', code: 'x' };
  return value;
}
export const prepare = (request, controls) => answer('prepare', request, controls, { status: 'ready', handle: {}, review: { request: 'repair', scope: 'user', reviewDigest: 'a'.repeat(64),
  steps: ${JSON.stringify([...setx])}.includes(request.repair + '/' + request.targets?.[0]) ? [write, run] : [write], environment: { repair: request.repair, targets: request.targets } } });
export const prepareRemoval = (request, controls) => answer('prepareRemoval', request, controls, { status: 'ok', handle: {},
  entries: [{ managementId: request.removals[0].managementId, disposition: 'prepared' }], review: { request: 'removal', scope: 'user', reviewDigest: 'b'.repeat(64), steps: [write] } });
export async function apply(handle, approval) {
  log('apply', approval);
  const file = join(process.env.AIH_TEST_HOME, '.aih', 'ca.pem');
  if (approval.reviewDigest === 'a'.repeat(64)) writeFileSync(file, 'applied CA');
  else rmSync(file);
  return { status: 'ok', completion: 'complete', reviewDigest: approval.reviewDigest };
}
export async function list() {
  const path = join(process.env.AIH_TEST_HOME, '.aih', 'ca.pem');
  return { status: 'ok', observation: 'complete', entries: existsSync(path) ? [{ managementId: 'node-npm-ca', members: [{ kind: 'file', path, state: 'matching' }] }] : [] };
}
export async function verifyMacosSession() { log('verify'); return { status: 'incomplete' }; }
` });
  Object.assign(process.env, { AIH_TEST_HOME: home, AIH_TEST_LOG: log, AIH_TEST_MODE: mode });
  t.after(() => { for (const name of ['AIH_TEST_HOME', 'AIH_TEST_LOG', 'AIH_TEST_MODE']) delete process.env[name]; });
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const snapshot = async () => Object.fromEntries((await Promise.all([home, project].map(async root => (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))))).flat().sort().map(file => [relative(base, file), file]));
  const bytes = async ({ includeWork = true } = {}) => JSON.stringify(await Promise.all(Object.entries(await snapshot())
    .filter(([name]) => includeWork || !name.replaceAll('\\', '/').startsWith('home/.aih/core/work/'))
    .map(async ([name, file]) => [name, createHash('sha256').update(await readFile(file)).digest('hex')])));
  return { consumer, calls, bytes };
}
const gone = path => assert.rejects(readFile(path), { code: 'ENOENT' });

// The repair preview as a person makes it: the page's own controls against the host's own endpoints.
async function repairPage(t, consumer, options = {}) {
  const adapter = createReportAdapter(consumer, options);
  const server = createServer((request, response) => adapter.handle(request, response, new URL(request.url, 'http://x').pathname));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port, real = globalThis.fetch, sent = [];
  t.after(async () => { globalThis.fetch = real; server.closeAllConnections(); server.close(); await adapter.close(); });
  const { signal, leave } = page();
  globalThis.location = { hash: '#intake/individual/diagnostics' };
  let waiting;
  globalThis.fetch = (url, init) => waiting = (async () => {
    const input = JSON.parse(init.body);
    const response = await real(origin + url, { ...init, headers: { ...init.headers, origin } });
    const answer = await response.json();
    sent.push({ input, answer });
    return { json: async () => answer };
  })();
  const { trustRepairControls } = await import('../../src/approved/machine.js');
  const view = trustRepairControls({ signal, data: {}, fullData: {} });
  view.open = true;
  view.dispatchEvent(new Event('toggle'));
  const idle = async () => { await Promise.resolve(); await waiting?.catch(() => {}); await new Promise(done => setTimeout(done, 20)); };
  await idle();
  const certificate = labelled(view, 'Public CA certificate');
  return { view, sent, leave, idle, close: adapter.close, post: async (path, body) => (await real(origin + path, { method: 'POST', body: JSON.stringify(body),
    headers: { origin, 'content-type': 'application/json', 'x-aih-client': session } })).json(),
  async preview(repair, target, route, pem) {
    labelled(view, 'Repair').set(repair);
    labelled(view, 'Target').set(target);
    labelled(view, 'Trust route').set(route);
    certificate.files = pem === undefined ? [] : [{ size: pem.length, text: async () => pem }];
    button(view, 'Preview repair').click();
    await new Promise(done => setTimeout(done, 5));
    await idle();
    return sent.at(-1)?.answer;
  } };
}

for (const [host, managed] of [['a personal host', false], ['a managed host', true]]) for (const { id, targets } of repairs) for (const target of targets) {
  test(`${host}: previewing ${id} for ${target} leaves the account home and project byte-identical and can never be applied`, async t => {
    const { consumer, calls, bytes } = await fixture(t);
    const before = await bytes();
    const { view, preview, post } = await repairPage(t, consumer, { managed: () => managed });
    for (const [route, pem] of [['file', publicCa], ['file', undefined], ['native', undefined]]) {
      const shown = await preview(id, target, route, pem);
      assert.equal(shown.status, 'ready', JSON.stringify(shown));
      assert.equal(await bytes(), before, route + (pem ? ' with a certificate' : ''));
      assert.equal(shown.id, undefined, 'no review id');
      assert.equal(shown.review.steps.length, setx.has(id + '/' + target) ? 2 : 1, 'every step is still shown');
      assert.match(view.textContent, /Core preparation · ready · Preview only/);
      assert.match(view.textContent, new RegExp('Guidance for prepare ' + id));
      for (const role of ['admin', 'enterprise', 'individual', undefined]) {
        const answer = await post('/api/machine-trust', { action: 'apply', reviewDigest: shown.review.reviewDigest, confirmed: true, role });
        assert.equal(answer.code, 'REVIEW_ONLY');
      }
    }
    const prepared = (await calls()).filter(([name]) => name === 'prepare');
    assert.equal(prepared.length, 3);
    // Without a certificate the request names no source, so Core reviews the trust it would use itself.
    assert.deepEqual(prepared.map(row => row[4] && { os: row[4].os, supplied: row[4].supplied.length }), [{ os: false, supplied: 1 }, null, null]);
    assert.ok(prepared.every(row => row[3] === true), 'every review can be cancelled before the host would end its process');
    for (const [, , file] of prepared) if (file) await gone(file);
    assert.ok(!(await calls()).some(([name]) => name === 'apply'));
  });
}

const otherReviews = [{ action: 'prepare-removal', managementId: 'node-npm-ca' }, { action: 'prepare-removal', managementId: 'ca-export-' + 'c'.repeat(64) },
  { action: 'prepare-export', format: 'pem', certificate: publicCa }, { action: 'prepare-export', format: 'pkcs7-der', output: 'exports/a.p7b' },
  { action: 'prepare-session', repair: 'node-npm-ca', target: 'node', context: 'terminal', certificate: publicCa }];
for (const managed of [false, true]) for (const mode of ['', 'blocked', 'fails']) {
  test(`removal, export and session reviews leave the account home and project byte-identical, managed ${managed}${mode && ', Core ' + mode}`, async t => {
    const { consumer, calls, bytes } = await fixture(t, { mode });
    const before = await bytes();
    const machine = createMachineTrust({ consumer, managed: () => managed });
    for (const input of otherReviews) {
      const shown = await machine.run(input, session);
      assert.equal(await bytes(), before, input.action);
      assert.equal(shown.id, undefined, JSON.stringify(shown));
      assert.equal(shown.status, mode === 'fails' ? 'failed' : mode === 'blocked' ? 'blocked' : input.action === 'prepare-removal' ? 'ok' : 'ready');
      if (!mode) assert.equal(shown.applyRefused.code, 'REVIEW_ONLY', input.action);
      assert.equal((await machine.run({ action: 'apply', reviewDigest: shown.review?.reviewDigest, confirmed: true }, session)).status, 'refused');
    }
    const made = await calls();
    assert.equal(made.length, otherReviews.length);
    assert.ok(made.every(row => row[3] === true));
    for (const [, , file] of made) if (file) await gone(file);
  });
}

for (const mode of ['blocked', 'fails']) test(`a repair preview that Core ${mode === 'fails' ? 'cannot finish' : 'blocks'} leaves nothing behind`, async t => {
  const { consumer, calls, bytes } = await fixture(t, { mode });
  const before = await bytes();
  const { preview } = await repairPage(t, consumer);
  assert.notEqual((await preview('jvm-ca', 'maven', 'file', publicCa)).status, 'ready');
  assert.equal(await bytes(), before);
  await gone((await calls())[0][2]);
});

test('an Enterprise User applies and removes through the page after approving each review', async t => {
  const { consumer, bytes, calls } = await fixture(t);
  const before = await bytes();
  const { view, preview, idle, sent, post, close } = await repairPage(t, consumer,
    { managed: true, role: () => 'enterprise', disposableMachineTrust: true });
  async function approve(label) {
    const submit = button(view, label);
    assert.equal(submit.disabled, true);
    const before = (await calls()).filter(([name]) => name === 'apply').length;
    submit.parent.dispatchEvent(new Event('submit', { cancelable: true }));
    await idle();
    assert.equal((await calls()).filter(([name]) => name === 'apply').length, before);
    submit.parent.querySelector('input').tick();
    assert.equal(submit.disabled, false);
    submit.parent.dispatchEvent(new Event('submit', { cancelable: true }));
    await idle();
    const { answer } = sent.findLast(({ input }) => input.action === 'apply');
    assert.equal(answer.status, 'applied');
    return answer;
  }
  const prepared = await preview('node-npm-ca', 'npm', 'file', publicCa);
  assert.ok(prepared.id);
  const refused = await post('/api/machine-trust', { action: 'apply', id: prepared.id, confirmed: true, reviewDigest: prepared.review.reviewDigest });
  assert.equal(refused.code, 'REVIEW_REQUIRED');
  assert.equal((await approve('Apply reviewed repair')).reviewDigest, prepared.review.reviewDigest);
  assert.notEqual(await bytes(), before);
  if (!button(view, 'Preview removal of node-npm-ca')) { button(view, 'Show what Core manages').click(); await idle(); }
  button(view, 'Preview removal of node-npm-ca').click();
  await idle();
  assert.match(view.textContent, /Ready for review/);
  assert.equal((await approve('Apply removal')).reviewDigest, 'b'.repeat(64));
  assert.match(view.textContent, /Removal applied/);
  assert.equal(await bytes(), before);
  await close();
});

test('a repair preview whose page is left meanwhile leaves nothing behind', async t => {
  const { consumer, calls, bytes } = await fixture(t, { mode: 'slow' });
  const before = await bytes();
  const { preview, leave } = await repairPage(t, consumer);
  setTimeout(leave, 250);
  await preview('node-npm-ca', 'npm', 'file', publicCa);
  for (let wait = 0; wait < 100 && (!(await calls()).length || await bytes() !== before); wait++) await new Promise(done => setTimeout(done, 50));
  assert.equal((await calls()).length, 1);
  assert.equal(await bytes(), before);
});

test('the administrator refusal comes from the session, never from the request', async t => {
  const { consumer, calls } = await fixture(t);
  const machine = createMachineTrust({ consumer });
  const apply = { action: 'apply', confirmed: true };
  assert.equal((await machine.run({ ...apply, role: 'individual' }, session, 'admin')).code, 'ADMIN_ROUTE');
  assert.equal((await machine.run({ ...apply, role: 'admin' }, session, 'enterprise')).code, 'REVIEW_ONLY');
  assert.equal((await machine.run({ ...apply, role: 'admin' }, session)).code, 'REVIEW_ONLY');
  assert.deepEqual(await calls(), []);
});

test('an operator-enabled host applies and removes only the repair bound to its current user review', async t => {
  const { consumer, calls, bytes } = await fixture(t);
  const before = await bytes();
  const { view, preview, post, close } = await repairPage(t, consumer, { disposableMachineTrust: true });
  const prepared = await preview('node-npm-ca', 'npm', 'file', publicCa);
  assert.ok(prepared.id, JSON.stringify(prepared));
  assert.equal(await bytes({ includeWork: false }), before);
  assert.ok(button(view, 'Apply reviewed repair'));
  const apply = { action: 'apply', id: prepared.id, reviewDigest: prepared.review.reviewDigest, confirmed: true };
  for (const wrong of [{}, { ...apply }, { ...apply, reviewDigest: 'b'.repeat(64) }]) {
    // This HTTP client has a different Workbench session from the page that opened the review.
    assert.equal((await post('/api/machine-trust', wrong)).status === 'applied', false);
  }
  assert.ok(!(await calls()).some(([name]) => name === 'apply'));
  await close();
  assert.equal(await bytes(), before);
  const machine = createMachineTrust({ consumer, disposableMachineTrust: true });
  t.after(() => machine.close());
  const review = await machine.run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: publicCa }, session);
  const approval = { ...apply, id: review.id, reviewDigest: review.review.reviewDigest };
  assert.equal((await machine.run({ ...approval, confirmed: false }, session)).status === 'applied', false);
  assert.equal((await machine.run({ ...approval, reviewDigest: 'x' }, session)).status === 'applied', false);
  assert.equal((await machine.run(approval, session)).status, 'applied');
  assert.notEqual(await bytes(), before);
  assert.equal((await machine.run(approval, session)).status === 'applied', false);
  const removal = await machine.run({ action: 'prepare-removal', managementId: 'node-npm-ca' }, session);
  assert.equal((await machine.run({ action: 'apply', id: removal.id, reviewDigest: removal.review.reviewDigest, confirmed: true }, session)).status, 'applied');
  assert.equal(await bytes(), before);
});

test('the guest operator selects the JVM baseline and an explicit Node OS probe uses only the published registry selector', async t => {
  const { consumer, calls } = await fixture(t);
  const configured = process.env.AIH_MACHINE_JKS;
  process.env.AIH_MACHINE_JKS = join(consumer, 'guest-baseline.jks');
  t.after(() => { if (configured === undefined) delete process.env.AIH_MACHINE_JKS; else process.env.AIH_MACHINE_JKS = configured; });
  const machine = createMachineTrust({ consumer, disposableMachineTrust: true });
  t.after(() => machine.close());
  const preview = input => machine.run({ action: 'prepare-repair', route: 'file', ...input }, session);
  await preview({ repair: 'jvm-ca', target: 'maven', baselineStore: 'browser-path' });
  await preview({ repair: 'node-os-trust', target: 'node', probeRegistry: true, originId: 'browser-origin' });
  const [[, jvm], [, node]] = await calls();
  assert.deepEqual(jvm.inputs, { baselineStore: process.env.AIH_MACHINE_JKS });
  assert.deepEqual(node.inputs, { originId: 'npm-registry' });
  assert.equal(node.network, 'declared');
  assert.equal(node.route, undefined);
  await machine.close();
});

test('bad input never reaches Core', async t => {
  const { consumer, calls } = await fixture(t);
  const machine = createMachineTrust({ consumer });
  const run = (input, id = session) => machine.run(input, id);
  const { preview, post } = await repairPage(t, consumer);
  assert.equal((await post('/api/report-diagnostics', { action: 'repair', repair: 'jvm-ca', target: 'npm', route: 'file' })).status, 'invalid');
  assert.equal((await preview('node-npm-ca', 'npm', 'file', 'not a certificate')).code, 'CERTIFICATE_INPUT_INVALID');
  for (const input of [{ format: 'zip' }, { format: 'pem', output: '../escape.pem' }, { format: 'pem', output: 'C:/escape.pem' }]) {
    assert.equal((await run({ action: 'prepare-export', ...input })).status, 'invalid');
  }
  assert.equal((await run({ action: 'prepare-export', format: 'pem', certificate: 'not a certificate' })).code, 'CERTIFICATE_INPUT_INVALID');
  assert.equal((await run({ action: 'prepare-removal', managementId: 'not-published' })).status, 'invalid');
  assert.equal((await run({ action: 'prepare-export' }, 'not-a-session')).status, 'invalid');
  assert.equal((await run({ action: 'delete-everything' })).status, 'invalid');
  assert.deepEqual(await calls(), []);
});

test('a managed host refuses session verification before Core runs', async t => {
  const { consumer, calls } = await fixture(t);
  const verify = { action: 'verify-session', managementId: 'node-npm-ca' };
  assert.equal((await createMachineTrust({ consumer, managed: () => true }).run(verify, session)).code, 'MANAGED_HOST');
  assert.deepEqual(await calls(), []);
  assert.equal((await createMachineTrust({ consumer }).run(verify, session)).status, 'incomplete');
});

test('native observation starts no client unless the operator allows it', async t => {
  const { consumer, calls } = await fixture(t);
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
  assert.deepEqual(await calls(), []);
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
