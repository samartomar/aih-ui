import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { nativeClientPanel } from '../../src/approved/native-client.js';
import { permitted } from '../server/api-access.mjs';
import { createReportAdapter } from '../server/report.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { labelled, page, settle } from './page-stub.mjs';

const consumer = process.env.AIH_TEST_NATIVE_CONSUMER;
const modelConsumer = process.env.AIH_TEST_NATIVE_MODEL_CONSUMER;
const receipt = process.env.AIH_TEST_NATIVE_REFUSAL;
const format = 'urn:aihq:core:native-verification-result:0.1.0';
const clients = [{ id: 'claude-code', name: 'Claude Code' }];
const windows = 'claude-win32-x64-2.1.285';

async function testServer(t, directory = consumer) {
  const adapter = createReportAdapter(directory);
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (!permitted(path, request.method, request.headers['x-test-role'])) return response.writeHead(403).end();
    if (!await adapter.handle(request, response, path)) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { adapter.close(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

function connectPanel(t, origin, getRole) {
  const network = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (path, options) => {
    if (path === '/api/approved-personal' || path === '/api/approved-enterprise') {
      return Promise.resolve({ json: async () => ({ status: 'unavailable' }) });
    }
    if (path === '/api/enterprise/github/policy') return Promise.resolve({ json: async () => ({}) });
    assert.match(path, /^\/api\/native-verification-(definitions|result)$/);
    return network(origin + path, { ...options, headers: { ...options.headers, origin, 'x-test-role': getRole() } });
  });
}

function fact(view, label) {
  return view.querySelectorAll('dt').find(node => node.textContent === label)?.parent.querySelector('dd').textContent;
}

test('the command requests Claude Opus 5.5 only after the user selects it', async t => {
  const definition = {
    id: windows, client: 'claude-code', state: 'candidate', clientVersions: ['2.1.285'],
    platform: { os: 'win32', arch: 'x64', execution: 'native', osRelease: '10.0.26200' },
    modelOption: 'claude-opus-5-5',
  };
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === '/api/approved-personal') return Response.json({ status: 'unavailable' });
    assert.equal(path, '/api/native-verification-definitions');
    return Response.json({ status: 'ok', version: '0.0.0-dev.1', definitions: [definition] });
  });
  const { signal } = page();
  const view = nativeClientPanel({ role: 'individual', signal, data: { clients } });
  for (let i = 0; i < 100 && !view.textContent.includes(windows); i++) await settle();
  labelled(view, 'Verification definition').set(windows);
  const model = labelled(view, 'Requested model');
  assert.ok(model);
  assert.equal(model.value, '');
  assert.match(model.textContent, /Claude Opus 5\.5/);
  labelled(view, 'Authorized max turns').set('2');
  labelled(view, 'Authorized max estimated cost (USD)').set('0.25');
  assert.doesNotMatch(view.querySelector('pre').textContent, /--model\b/);
  model.set('claude-opus-5-5');
  assert.match(view.querySelector('pre').textContent, /--model claude-opus-5-5\b/);
  model.set('');
  assert.doesNotMatch(view.querySelector('pre').textContent, /--model\b/);
});

test('a signed-in Windows definition prepares the command for the current verification profile', async t => {
  const id = windows + '-signed-in-profile';
  const definition = {id, client: 'claude-code', state: 'candidate', clientVersions: ['2.1.285'],
    platform: {os: 'win32', arch: 'x64', execution: 'native', osRelease: '10.0.26200'},
    authenticationMode: 'signed-in-profile', modelOption: 'claude-opus-5-5', isolationMechanism: 'none'};
  t.mock.method(globalThis, 'fetch', async path => Response.json(path === '/api/native-verification-definitions'
    ? {status: 'ok', definitions: [definition]} : {status: 'unavailable'}));
  const { signal } = page();
  const view = nativeClientPanel({role: 'individual', signal, data: {clients}});
  for (let i = 0; i < 100 && !view.textContent.includes(id); i++) await settle();
  labelled(view, 'Verification definition').set(id);
  labelled(view, 'Authorized max turns').set('4');
  labelled(view, 'Authorized max estimated cost (USD)').set('5');
  assert.doesNotMatch(view.querySelector('pre').textContent, /aih verify-client/);
  labelled(view, 'Requested model').set('claude-opus-5-5');
  assert.match(view.querySelector('pre').textContent, /--signed-in-profile "%CLAUDE_CONFIG_DIR%" --model claude-opus-5-5/);
  assert.doesNotMatch(view.textContent, /verification-bindings\.json/);
});

test('the imported requested model remains distinct from session observations', async t => {
  const result = {
    status: 'ok', completion: 'incomplete', verdict: 'unverified', proofScope: 'none',
    authenticationMode: 'signed-in-profile', profileVerification: 'unverified',
    package: { version: '0.0.0-dev.1' }, client: { id: 'claude-code', requestedModel: 'claude-opus-5-5' },
    cleanup: { processes: 'confirmed', files: 'removed' }, security: { sandbox: {}, hostSecretIsolation: {} },
    survivingProcesses: [], diagnostics: [], stages: [], limits: {},
  };
  let sessions;
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === '/api/approved-personal') return Response.json({ status: 'unavailable' });
    if (path === '/api/native-verification-definitions') return Response.json({ status: 'ok', version: '0.0.0-dev.1', definitions: [] });
    assert.equal(path, '/api/native-verification-result');
    return Response.json({ status: 'ok', result: { ...result, sessions } });
  });
  const { signal } = page();
  const view = nativeClientPanel({ role: 'individual', signal, data: { clients } });
  const input = labelled(view, 'Core verification result JSON');
  for (sessions of [[], [{ index: 1, observedModel: 'claude-opus-5-5' }, { index: 2 }]]) {
    const name = `model-result-${sessions.length}.json`;
    input.files = [new File(['{}'], name)];
    input.dispatchEvent(new Event('change'));
    for (let i = 0; i < 100 && !view.textContent.includes(name); i++) await settle();
    assert.equal(fact(view, 'Requested model'), 'claude-opus-5-5');
    assert.equal(fact(view, 'Signed-in profile check'), 'unverified');
    if (!sessions.length) {
      assert.equal(fact(view, 'Observed session model'), 'Not observed');
    } else {
      assert.equal(fact(view, 'Observed model for session 1'), 'claude-opus-5-5');
      assert.equal(fact(view, 'Observed model for session 2'), 'Not observed');
    }
  }
});

test('both user roles select a candidate and inspect a native verification refusal', { skip: !consumer }, async t => {
  const origin = await testServer(t);
  let role;
  connectPanel(t, origin, () => role);

  const { api } = await loadPublic(consumer, '@aihq/core', './contracts');
  const example = api.schemas[format].fixtures.valid;
  const result = receipt ? JSON.parse((await readFile(receipt, 'utf8')).trimEnd().split('\n').at(-1)).result : example;
  const bytes = JSON.stringify(result);
  const file = new File([bytes], 'native-verification.json', { type: 'application/json' });
  for (role of ['enterprise', 'individual']) {
    const { signal } = page();
    const view = nativeClientPanel({ role, signal, data: { clients } });
    const definition = labelled(view, 'Verification definition');
    assert.ok(definition, role + ' can choose a verification definition');
    for (let i = 0; i < 100 && !definition.children.some(option => option.value === windows); i++) await settle();
    assert.ok(definition.children.some(option => option.value === windows));
    definition.set(windows);
    assert.match(view.textContent, /10\.0\.26200/);
    assert.match(view.textContent, /--candidate-smoke/);
    assert.match(view.textContent, /hygiene evidence only.*whole-client isolation.*incomplete.*unverified/i);
    assert.match(view.textContent, /Start with a fresh sign-in to the tool using the verification profile in the environment that will run the check\./);
    assert.match(view.textContent, /Repeat the sign-in if you move to another environment\./);
    assert.match(view.textContent, /In a dedicated guest, sign in and run the command inside the guest\./);
    assert.match(view.textContent, /host bindings for that sign-in/);
    assert.doesNotMatch(view.textContent, /dedicated test identity/);
    const turns = labelled(view, 'Authorized max turns');
    const cost = labelled(view, 'Authorized max estimated cost (USD)');
    assert.doesNotMatch(view.textContent, /aih verify-client claude-code/);
    turns.set('2');
    cost.set('0.25');
    assert.match(view.textContent, /aih verify-client claude-code --candidate-smoke --host-bindings verification-bindings\.json --max-turns 2 --max-estimated-cost-usd 0\.25 --json > native-verification\.json/);
    const input = labelled(view, 'Core verification result JSON');
    input.files = [file];
    input.dispatchEvent(new Event('change'));
    for (let i = 0; i < 100 && !view.textContent.includes('platform-unsupported'); i++) await settle();
    assert.match(view.textContent, /platform-unsupported/);
    assert.equal(fact(view, 'Observed platform'), receipt ? 'linux · x64 · native · 6.8.0-149-generic' : 'darwin · arm64 · native · 25.0.0');
    assert.equal(fact(view, 'Admission mode'), receipt ? 'Candidate smoke' : 'Admitted definitions only');
    assert.equal(fact(view, 'Proof scope'), 'none');
    assert.equal(fact(view, 'Verdict'), 'unverified');
    assert.equal(fact(view, 'Process cleanup'), 'not-created');
    assert.equal(fact(view, 'File cleanup'), 'not-created');
    assert.equal(fact(view, 'Sessions started'), '0');
    assert.equal(fact(view, 'Time budget (ms)'), '180000');
    assert.equal(fact(view, 'Result file SHA-256'), createHash('sha256').update(bytes).digest('hex'));
    assert.equal(fact(view, 'Estimated cost (USD)'), 'Unknown');
    assert.match(view.textContent, /source has not been authenticated/i);
    input.files = [new File(['{"schema":"urn:aihq:core:native-verification-result:1.0.0"}'], 'wrong-result.json')];
    input.dispatchEvent(new Event('change'));
    for (let i = 0; i < 100 && !view.textContent.includes('0.1.0 format'); i++) await settle();
    assert.match(view.textContent, /Choose a Core native verification result in the 0\.1\.0 format/);
    assert.equal(fact(view, 'Verdict'), undefined);
  }
});

test('matching labels do not establish an exact definition identity', { skip: !consumer }, async t => {
  const origin = await testServer(t);
  connectPanel(t, origin, () => 'individual');
  const { signal } = page();
  const view = nativeClientPanel({ role: 'individual', signal, data: { clients } });
  const definition = labelled(view, 'Verification definition');
  for (let i = 0; i < 100 && !definition.children.some(option => option.value === windows); i++) await settle();
  assert.ok(definition.children.some(option => option.value === windows));
  definition.set(windows);
  const { api } = await loadPublic(consumer, '@aihq/core', './contracts');
  const candidate = {
    ...api.schemas[format].fixtures.valid,
    platform: { os: 'win32', arch: 'x64', execution: 'native', osRelease: '10.0.26200' },
    client: { id: 'claude-code', observedVersion: '2.1.285' },
    admission: 'candidate-smoke',
  };
  const input = labelled(view, 'Core verification result JSON');
  for (const digit of ['a', 'b', null]) {
    const sha256 = digit?.repeat(64);
    const name = `result-${digit}.json`;
    input.files = [new File([JSON.stringify({ ...candidate, adapter: sha256 ? { id: windows, sha256 } : null })], name)];
    input.dispatchEvent(new Event('change'));
    for (let i = 0; i < 100 && !view.textContent.includes(name); i++) await settle();
    assert.match(view.textContent, /Format checked by installed Core/);
    assert.equal(fact(view, 'Reported definition SHA-256'), sha256 ?? 'Not reported');
    assert.equal(fact(view, 'Selection comparison'), sha256
      ? 'The reported ID, tool, platform, version and mode match. Exact definition identity is unknown.'
      : 'The result does not identify a definition.');
  }
});

test('native result import accepts only bounded same-origin Core results', { skip: !consumer }, async t => {
  const origin = await testServer(t);
  const post = (body, from = origin) => fetch(origin + '/api/native-verification-result', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: from, 'x-test-role': 'enterprise' }, body,
  });
  const bad = JSON.stringify({ schema: format, verdict: 'verified' });
  assert.equal((await post(bad, 'http://example.invalid')).status, 403);
  assert.equal((await post(bad)).status, 422);
  assert.equal((await post(Uint8Array.of(123, 195, 40, 125))).status, 400);
  assert.equal((await post(' '.repeat(2_097_153))).status, 413);
});

test('the host advertises and imports model selection according to the installed Core contract', { skip: !consumer || !modelConsumer }, async t => {
  const legacy = await testServer(t);
  const current = await testServer(t, modelConsumer);
  const post = (origin, route, body) => fetch(origin + '/api/native-verification-' + route, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-test-role': 'enterprise' }, body: JSON.stringify(body),
  });
  const definitions = async origin => {
    const response = await post(origin, 'definitions', {});
    assert.equal(response.status, 200);
    return (await response.json()).definitions.find(definition => definition.id === windows);
  };
  assert.equal((await definitions(legacy)).modelOption, undefined);
  assert.equal((await definitions(current)).modelOption, 'claude-opus-5-5');

  const { api } = await loadPublic(modelConsumer, '@aihq/core', './contracts');
  const fixture = api.schemas[format].fixtures.valid;
  const result = { ...fixture, client: { ...fixture.client, requestedModel: 'claude-opus-5-5' } };
  assert.equal((await post(legacy, 'result', result)).status, 422);
  const imported = await post(current, 'result', result);
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).result.client.requestedModel, 'claude-opus-5-5');
});
