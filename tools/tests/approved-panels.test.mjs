import assert from 'node:assert/strict';
import test from 'node:test';
import { button, labelled, page, settle } from './page-stub.mjs';

page();
const panelOf = async () => (await import('../../src/approved/operation-panel.js').catch(() => import('../../src/approved/operation-review.js'))).operationPanel;
const review = { reviewDigest: 'digest', steps: [{ sentence: 'Writes a', op: 'write', path: 'a' }] };
const ready = { status: 'ready', id: 'one', project: '/p', review };

// Answers each endpoint from a table and records what was asked.
function host(t, answers) {
  const sent = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options) => {
    const path = String(url).replace('/api/approved-personal', '') || '/';
    const body = options?.body && JSON.parse(options.body);
    sent.push({ path, body });
    const answer = answers[path];
    const value = typeof answer === 'function' ? await answer(body) : answer ?? { status: 'configured', project: '/p' };
    return { json: async () => value };
  };
  return sent;
}

async function panel(t, answers, extra = {}) {
  const { signal } = page();
  const sent = host(t, answers);
  const api = { role: 'individual', signal, draft: {}, data: { items: [{ itemId: 'one', inputDefinitions: [{ name: 'ROOT', secret: false }, { name: 'KEY', secret: true }] }] } };
  const view = (await panelOf())(api, { title: 'Change', label: 'Prepare it', clients: [{ id: 'claude-code', name: 'Claude' }, { id: 'codex', name: 'Codex' }],
    build: () => ({ scope: 'project', folder: { path: 'own' }, ...extra }) }).node;
  await settle();
  labelled(view, 'Confirm the project folder').tick();
  await settle();
  const press = async label => { button(view, label).click(); await settle(); };
  const status = () => view.all().find(element => element.attributes.role === 'status').textContent;
  return { view, sent, press, status, target: labelled(view, 'CLI target') };
}

test('a CLI changed while Core prepares never relabels or keeps the earlier review', async t => {
  let release;
  const { view, sent, press, target } = await panel(t, { '-prepare': () => new Promise(done => { release = () => done(ready); }), '-cancel': { status: 'cancelled' } });
  await press('Prepare it');
  assert.equal(target.disabled, true, 'the CLI cannot change while Core prepares');
  // A change that still arrives makes the answer stale.
  target.set('codex');
  release();
  await settle();
  assert.equal(button(view, 'Apply this reviewed change'), undefined);
  assert.ok(sent.some(({ path }) => path === '-cancel'), 'the stale review is cancelled on the host');
  assert.ok(!view.textContent.includes('digest'));
});

test('a lost connection at Apply is reported and the earlier message does not stay', async t => {
  const { view, press, status } = await panel(t, { '-prepare': ready, '-apply': () => { throw new TypeError('Failed to fetch'); } });
  await press('Prepare it');
  labelled(view, 'I reviewed this change').tick();
  await press('Apply this reviewed change');
  assert.match(status(), /outcome is unknown/);
});

test('a review-only answer offers no approval', async t => {
  const { view, press, status } = await panel(t, { '-prepare': { ...ready, id: undefined, status: 'review-only', reason: 'Review only.' } });
  await press('Prepare it');
  assert.equal(button(view, 'Apply this reviewed change'), undefined);
  assert.equal(status(), 'Review only.');
});

test('an existing file, a missing source and a missing value can be resolved in the panel', async t => {
  const answers = [
    { status: 'blocked', review: { ...review, conflicts: [{ managementId: 'm', step: 0, target: 'a', choices: ['replace'], observedSha256: 'o', existing: 'mine' }] } },
    { status: 'refused', code: 'input-missing', missingInput: { item: 'one', input: 'KEY' } },
    { status: 'refused', code: 'input-missing', missingInput: { item: 'one', input: 'ROOT' } }, ready];
  const { view, sent, press } = await panel(t, { '-prepare': () => answers.shift(), '-apply': { status: 'applied', fileState: 'match', runId: 'r',
    steps: [{ step: 0, application: 'applied', verification: { status: 'passed' } }], members: [{ path: 'a', outcome: 'written', check: 'present-matching' }] } });
  labelled(view, 'Allow fetching').tick();
  await press('Prepare it');
  labelled(view, 'Conflict resolution').set('replace');
  await press('Prepare with these resolutions');
  assert.equal(labelled(view, 'KEY').type, 'password');
  labelled(view, 'KEY').set('private');
  await press('Prepare with this value');
  labelled(view, 'ROOT').set('C:/root');
  await press('Prepare with this value');
  const last = sent.filter(({ path }) => path === '-prepare').at(-1).body;
  assert.equal(last.acquire, true);
  assert.deepEqual(last.resolutions, [{ managementId: 'm', step: 0, choice: 'replace', observedSha256: 'o' }]);
  assert.deepEqual([last.inputs, last.privateInputs], [{ one: { ROOT: 'C:/root' } }, { one: { KEY: 'private' } }]);
  labelled(view, 'I reviewed this change').tick();
  await press('Apply this reviewed change');
  const applied = sent.find(({ path }) => path === '-apply').body;
  assert.deepEqual(applied.privateInputs, { one: { KEY: 'private' } });
  assert.match(view.textContent, /Step outcomes/);
  assert.match(view.textContent, /a · written · present-matching/);
});

test('a review names what Core reproduced apart from the origin a person typed', async () => {
  const { reviewFacts } = await import('../../src/approved/recipe-setup.js');
  const rows = Object.fromEntries(reviewFacts({ review: { origin: { recipe: { id: 'base', sha256: 'f'.repeat(64), repository: 'https://example.test/r', commit: 'ab'.repeat(20) } } } }));
  for (const [label, text] of Object.entries(rows)) if (/reproduced|proved/i.test(label + text)) assert.ok(!/example\.test|abab/.test(text), label + ': ' + text);
  assert.match(rows['Recipe Core reproduced'], /^base · f{64}$/);
  assert.match(rows['Declared recipe origin'], /example\.test.*not checked by Core/);
});

async function trust(t, answers) {
  const { signal } = page();
  globalThis.location = { hash: '#intake/individual/diagnostics' };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const sent = [];
  globalThis.fetch = async (url, { body }) => {
    const input = JSON.parse(body);
    sent.push(input);
    const answer = answers[input.action];
    const value = typeof answer === 'function' ? await answer(input) : answer;
    return { json: async () => value };
  };
  const { trustRepairControls } = await import('../../src/approved/machine.js');
  const view = trustRepairControls({ signal, data: {}, fullData: {} });
  view.open = true;
  view.dispatchEvent(new Event('toggle'));
  await settle();
  return { view, sent, press: async label => { button(view, label).click(); await settle(); } };
}
const definitions = { status: 'ok', repairs: [{ id: 'node-npm-ca', targets: ['npm'] }], platform: { os: 'win32', release: '1', architecture: 'x64' }, capabilities: [] };
const trustReview = { request: 'repair', steps: [{ op: 'file.write', root: 'user', path: '.npmrc', sentence: 'Writes' }], environment: {}, reviewDigest: 'd' };

test('a machine trust review says it is review only, offers nothing to apply and shows Core’s guidance', async t => {
  const { view, sent, press } = await trust(t, { definitions, repair: { status: 'ready', id: 'held', review: trustReview, guidance: { items: [{ summary: 'Ask your administrator.' }] } } });
  await press('Preview repair');
  assert.ok(!view.all().some(element => element.tag === 'button' && /apply|discard/i.test(element.own)));
  assert.match(view.textContent, /does not offer Apply/);
  assert.match(view.textContent, /Ask your administrator\./);
  assert.doesNotMatch(view.textContent, /after Apply|yours are unchanged|want Core to make/);
  assert.ok(sent.every(input => !('role' in input)), 'the page names no role');
});

test('a certificate the host rejects is marked and focused', async t => {
  const { view, press } = await trust(t, { definitions, repair: { status: 'invalid', code: 'CERTIFICATE_INPUT_INVALID', reason: 'Choose a PEM file.' } });
  await press('Preview repair');
  const certificate = labelled(view, 'Public CA certificate');
  assert.equal(certificate.attributes['aria-invalid'], 'true');
  assert.equal(view.textContent.split('Choose a PEM file.').length, 2, 'the reason is stated once');
  assert.equal(document.activeElement, certificate);
});

test('a lost connection during a trust review or inventory is reported', async t => {
  const lost = () => { throw new TypeError('Failed to fetch'); };
  const { view, press } = await trust(t, { definitions, repair: lost, inventory: lost });
  await press('Preview repair');
  await press('Show what Core manages');
  assert.match(view.textContent, /The host did not answer this review\./);
  assert.match(view.textContent, /The host did not answer\./);
});

test('a kept choice offers only a review its role can open', async t => {
  const entry = (kind, decision) => ({ managementId: kind, installState: 'complete', members: {}, claims: [], decision, update: { kind, state: 'available', path: 'changes', installedVersion: 'a', offeredVersion: 'b' } });
  const accepted = { decision: 'accepted', recordedAt: 'now', installedVersion: 'a', offeredVersion: 'b' };
  const show = async (role, kind, decision) => {
    const { signal } = page();
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, options) => ({ json: async () => !options?.body ? { status: 'configured', project: '/p' }
      : JSON.parse(options.body).action === 'decide' ? { status: 'recorded' }
      : { status: 'ready', observation: 'complete', durable: true, installed: [entry(kind, decision)], suggestions: [], decisions: [], trials: [] } });
    const { maintenancePanel } = await import('../../src/approved/installed-maintenance.js');
    const opened = [];
    document.addEventListener('aih-installed-accept', event => opened.push(event.detail));
    const view = maintenancePanel({ role, signal, route: step => '#' + step });
    await settle();
    button(view, 'Check updates and suggestions').click();
    await settle();
    return { view, opened };
  };
  for (const role of ['enterprise', 'individual']) {
    const { view } = await show(role, 'catalog', accepted);
    assert.equal(button(view, 'Review the accepted update'), undefined, role);
    assert.ok(view.all().some(element => element.tag === 'a' && element.href === '#preview'), role + ' is sent to Preview and verify');
  }
  const managed = await show('enterprise', 'authored', accepted);
  assert.equal(button(managed.view, 'Review the accepted update'), undefined);
  assert.match(managed.view.textContent, /not updated here/);
  const own = await show('individual', 'authored', accepted);
  button(own.view, 'Review the accepted update').click();
  assert.deepEqual(own.opened, [{ managementId: 'authored', path: 'changes' }]);
  const open = await show('enterprise', 'catalog', null);
  button(open.view, 'Accept').click();
  await settle();
  assert.deepEqual(open.opened, [], 'nothing is opened that this role cannot review');
});
