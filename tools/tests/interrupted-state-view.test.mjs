import assert from 'node:assert/strict';
import test from 'node:test';
import { maintenancePanel } from '../../src/approved/installed-maintenance.js';
import { removalReview } from '../../src/approved/removal-review.js';
import { projectPreparation } from '../../src/approved/project-review.js';
import { button, labelled, page, settle } from './page-stub.mjs';

const project = '/fixture-project';
const installed = [
  { managementId: 'interrupted-notes', installState: 'interrupted', members: {}, authored: true, recovery: { canFinish: true } },
  { managementId: 'new-core-state', installState: 'future-core-value', members: {} },
].map(entry => ({ ...entry, update: { kind: 'unknown', state: 'unknown' }, claims: [] }));

function fixture(t, reply) {
  const { signal } = page();
  const requests = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options) => {
    const body = options?.body && JSON.parse(options.body);
    requests.push({ url, body });
    return { json: async () => reply(url, body) };
  };
  return { signal, requests };
}

test('Installed changes explain how to finish an unrecorded selection and still offer reviewed removal', async t => {
  const reason = 'Reopen the original source and enter the values it needs.';
  const { signal, requests } = fixture(t, (_url, body) => {
    if (!body) return { status: 'configured', project };
    return { status: 'ready', observation: 'complete', durable: true, suggestions: [], decisions: [], trials: [],
      installed: [
        { ...installed[0], recovery: { canFinish: false, reason, reopen: 'content' } },
        { ...installed[0], managementId: 'older-install', recovery: undefined },
      ] };
  });
  const view = maintenancePanel({ role: 'individual', signal, route: step => '#' + step });
  await settle();
  button(view, 'Check updates and suggestions').click();
  await settle();
  assert.equal(button(view, 'Finish'), undefined);
  assert.ok(view.textContent.includes(reason));
  assert.match(view.textContent, /To finish, reopen the original source/);
  assert.ok(view.all().some(element => element.tag === 'a' && element.href === '#content' && element.own === 'Open Catalog and your files'));
  assert.equal(view.all().filter(element => element.tag === 'button' && element.own === 'Remove').length, 2);
  assert.equal(requests.filter(({ body }) => body?.area === 'recovery').length, 0);
});

test('Installed changes distinguish an interrupted install and put Core review before Apply', async t => {
  const { signal, requests } = fixture(t, (_url, body) => {
    if (!body) return { status: 'configured', project };
    if (body.area === 'maintenance') return { status: 'ready', observation: 'complete', durable: true, installed,
      suggestions: [], decisions: [], trials: [] };
    if (body.action === 'prepare') return { status: 'ready', id: 'id', project,
      review: { reviewDigest: 'digest', steps: [{ sentence: 'Write the second note.' }] } };
    return { status: 'applied' };
  });
  const view = maintenancePanel({ role: 'individual', signal, route: step => '#' + step });
  await settle();
  button(view, 'Check updates and suggestions').click();
  await settle();
  assert.match(view.textContent, /Interrupted install/);
  assert.match(view.textContent, /stopped before Core finished/);
  assert.match(view.textContent, /future-core-value/);
  assert.ok(button(view, 'Remove'));
  assert.equal(button(view, 'Apply reviewed recovery'), undefined);
  button(view, 'Finish').click();
  await settle();
  assert.equal(requests.at(-1).body.operation, 'finish');
  assert.equal(requests.at(-1).body.managementId, 'interrupted-notes');
  assert.match(view.textContent, /Write the second note/);
  assert.equal(button(view, 'Apply reviewed recovery').disabled, true);
  labelled(view, 'I approve the reviewed recovery').tick();
  button(view, 'Apply reviewed recovery').click();
  await settle();
  assert.ok(requests.some(({ body }) => body?.action === 'apply' && body.reviewDigest === 'digest' && body.confirmed === true));
});

test('the administrator sees the state and the authorized handoff in their read-only review', async t => {
  const { signal, requests } = fixture(t, () => ({ status: 'reviewed', project, observation: 'complete', otherInstalls: 0, unreviewed: 0,
    changes: installed.map(entry => ({ ...entry, disposition: 'available', owned: [], removal: [], files: [] })) }));
  const view = removalReview({ role: 'admin', signal });
  button(view, 'Review installed changes and their removal').click();
  await settle();
  assert.match(view.textContent, /Interrupted install/);
  assert.match(view.textContent, /Enterprise User/);
  assert.match(view.textContent, /future-core-value/);
  for (const name of ['Finish', 'Remove', 'Apply reviewed recovery']) assert.equal(button(view, name), undefined);
  assert.equal(requests.length, 1);
});

for (const role of ['individual', 'enterprise']) test(`${role} Preview shows only applicable interrupted controls and retains Core's other state`, async t => {
  const { signal, requests } = fixture(t, (url, body) => {
    if (body?.action === 'prepare') return { status: 'refused', reason: 'Core refused the review.' };
    if (String(url).includes('-inventory?')) return { status: 'ready', observation: 'complete', project, entries: installed.map(entry => ({
      ...entry, members: [], ...(entry.authored && { change: { identity: 'sha256:fixture' } }),
    })) };
    return { status: 'configured', project };
  });
  const source = { commitSha: 'a'.repeat(40) };
  const api = { role, signal, data: {}, draft: { items: [], clients: ['codex'] },
    ...(role === 'enterprise' && { published: { source, selection: { clients: ['codex'], files: [] } } }) };
  const view = document.createElement('div');
  projectPreparation(view, api, [], [{ id: 'codex', name: 'Codex' }], role === 'enterprise');
  await settle();
  labelled(view, 'Use this project folder').tick();
  button(view, 'Check installed files and ownership').click();
  await settle();
  assert.match(view.textContent, /Interrupted install/);
  assert.match(view.textContent, /future-core-value/);
  assert.equal(view.all().filter(element => element.tag === 'button' && element.own === 'Finish').length, 1);
  button(view, 'Remove').click();
  await settle();
  const sent = requests.find(({ body }) => body?.area === 'recovery').body;
  assert.equal(sent.operation, 'remove');
  assert.equal(sent.binding, project);
  assert.equal(sent.scope, 'project');
  assert.deepEqual(sent.source, role === 'enterprise' ? source : undefined);
  assert.equal(sent.client, role === 'enterprise' ? 'codex' : undefined);
  assert.equal(button(view, 'Apply reviewed recovery'), undefined);
  assert.match(view.textContent, /Core refused the review/);
});
