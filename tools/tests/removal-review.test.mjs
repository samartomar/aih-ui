import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { accessOf, permitted } from '../server/api-access.mjs';
import { createInstalledRoutes, INSTALLED_ROUTE, REMOVAL_ROUTE } from '../server/installed-routes.mjs';
import { shownRemovals } from '../server/removal-review.mjs';
import { callServiceAsync } from '../server/service-client.mjs';
import { effectLines } from '../../src/approved/removal-review.js';

const session = '00000000-0000-4000-8000-000000000000';

// A stand-in Core with two authored changes and one Catalog install. Every call is logged, because the review has its own process.
async function host(t, { managed = true, administrator = async () => true, configured = true, moving = false, slow = false, limit, unreadable = false } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'aih-removal-review-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const consumer = join(base, 'consumer'), project = join(base, 'project'), log = join(base, 'calls.log');
  await mkdir(consumer);
  await mkdir(project);
  await cp(fileURLToPath(new URL('../service', import.meta.url)), join(consumer, 'service'), { recursive: true });
  if (limit) {
    const file = join(consumer, 'service/machine-review.mjs'), source = await readFile(file, 'utf8');
    assert.ok(source.includes('REVIEW_LIMIT_MS = 90_000'));
    await writeFile(file, source.replace('REVIEW_LIMIT_MS = 90_000', 'REVIEW_LIMIT_MS = ' + limit));
  }
  const publish = async (name, files) => {
    const root = join(consumer, 'node_modules/@aihq', name);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '0.0.0-test', type: 'module',
      exports: Object.fromEntries(Object.keys(files).map(key => [key, './' + (key.slice(2).replace('/', '-') || 'index') + '.mjs'])) }));
    for (const [key, source] of Object.entries(files)) await writeFile(join(root, (key.slice(2).replace('/', '-') || 'index') + '.mjs'), source);
  };
  await publish('catalog', { './node': 'export {};', './reader': 'export {};', './contracts': 'export {};' });
  await publish('scan', { './read': 'export {};' });
  await publish('core', {
    './contracts': 'export const stateLocation = { root: { base: "userHome", segments: [".core-test"] } };',
    '.': `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const log = (...row) => appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.pid, ...row]) + '\\n');
const at = (request, ...parts) => join(request.target.project, ...parts);
export const resolveStateLocation = () => ({ status: 'ok', root: ${JSON.stringify(join(base, 'state'))} });
let reads = 0;
export async function list(request) { log('list', request); reads += 1;
  if (${unreadable} && reads > 1) return { status: 'refused', reason: 'Core refused the second reading.' };
  return { status: 'ok', observation: 'complete', entries: [
    { managementId: 'local.a', change: { identity: 'sha256:a' }, installState: 'complete', claims: [{ cli: 'x', project: 'C:/someone/else' }], members: [
      { kind: 'file', path: at(request, 'docs', 'a.md'), state: 'matching', secret: 'never shown' },
      { kind: 'text-block', path: at(request, 'n.md'), blockId: 'k', state: 'changed-by-you' },
      { kind: 'file', path: join(request.target.project, '..', 'elsewhere', 'private.md'), state: 'matching' }] },
    { managementId: 'local.b', change: { identity: 'sha256:b' }, installState: 'complete', members: [{ kind: 'file', path: at(request, 'b.md'), state: 'matching' }] },
    { managementId: 'framework.skill.c', items: [], installState: ${moving} && reads > 1 ? 'interrupted' : 'complete', members: [{ kind: 'file', path: at(request, 'c.md'), state: 'matching' }] }] }; }
export async function prepareRemoval(request) { log('prepareRemoval', request);
  if (${slow}) await new Promise(done => setTimeout(done, 60000));
  // Core's own checks keep the process busy, so a timer gets no turn while one change is reviewed.
  for (const end = Date.now() + ${limit ? limit * 2 : 0}; Date.now() < end;);
  const id = request.removals[0].managementId;
  if (id === 'local.b') return { status: 'ok', entries: [{ managementId: id, disposition: 'retained', members: [] }] };
  return { status: 'ok', handle: { token: 'the handle' }, entries: [{ managementId: id, disposition: 'prepared', status: 'ready', members: [
      { kind: 'file', path: at(request, 'docs', 'a.md'), action: 'restore', reason: 'pre-existing-value' }, { kind: 'text-block', path: at(request, 'n.md'), action: 'keep-changed' }] }],
    review: { request: 'removal', scope: 'project', reviewDigest: 'd'.repeat(64), steps: [{ step: 0, op: 'remove', managementId: id, sentence: '', cantPromise: null, effect: 'replace-file', path: at(request, 'docs', 'a.md') }] } }; }
export async function prepare() { log('prepare'); throw Error('not expected'); }
export async function apply() { log('apply'); throw Error('not expected'); }
` });
  const routes = createInstalledRoutes({ consumer, project: configured ? project : undefined, managed, administrator, stateDirectory: base });
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (!(await routes.handle(request, response, path))) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (body, { path = REMOVAL_ROUTE, headers = {}, method = 'POST' } = {}) => {
    const response = await fetch(origin + path, { method, headers: { origin, 'content-type': 'application/json', 'x-aih-client': session, ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const abandon = () => { const gone = new AbortController(); return { gone, done: fetch(origin + REMOVAL_ROUTE, { method: 'POST', body: '{}', signal: gone.signal, headers: { origin, 'content-type': 'application/json' } }).catch(error => error.name) }; };
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { call, calls, project, consumer, abandon };
}

test('only an administrator session may call the removal review', () => {
  assert.equal(accessOf(REMOVAL_ROUTE), 'admin');
  for (const method of ['GET', 'POST']) assert.equal(permitted(REMOVAL_ROUTE, method, 'enterprise'), false);
  assert.equal(permitted(REMOVAL_ROUTE, 'POST', 'admin'), true);
});

test('the review is refused without an organization destination or publishing access, before Core is asked', async t => {
  for (const options of [{ managed: false }, { managed: null }, { administrator: async () => false }, { administrator: async () => 'yes' },
    { administrator: async () => { throw Error('no access'); } }, { administrator: () => { throw Error('no access'); } }, { administrator: null }]) {
    const { call, calls } = await host(t, options);
    const answer = await call({});
    assert.equal(answer.status, 403);
    assert.equal(answer.body.code, 'ADMINISTRATOR_HOST');
    assert.deepEqual(await calls(), []);
  }
});

test('the review must come from the Workbench page itself and takes no input', async t => {
  const { call, calls } = await host(t);
  assert.equal((await call({}, { headers: { origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call({}, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await call({}, { method: 'GET' })).status, 405);
  for (const body of [{ project: 'C:/other' }, { path: '..' }, { binding: 'x' }, { scope: 'user' }, { managementId: 'local.a' }, { action: 'apply', id: session, reviewDigest: 'd'.repeat(64), confirmed: true }, [], null, 'x']) {
    const refused = await call(body);
    assert.deepEqual([refused.status, refused.body.code], [400, 'REVIEW_ONLY'], JSON.stringify(body));
  }
  assert.deepEqual(await calls(), []);
  assert.equal((await (await host(t, { configured: false })).call({})).body.status, 'unavailable');
});

test('the review states each effect, its owner and its removal, and holds nothing that could be applied', async t => {
  const { call, calls, project } = await host(t);
  const { status, body } = await call({});
  assert.equal(status, 200);
  assert.deepEqual(body, { status: 'reviewed', code: 'REVIEW_ONLY', project, observation: 'complete', unreviewed: 0, otherInstalls: 1, changes: [
    { managementId: 'local.a', identity: 'sha256:a', installState: 'complete', disposition: 'prepared', owned: [
      { kind: 'file', path: 'docs/a.md', state: 'matching', action: 'restore' },
      { kind: 'text-block', path: 'n.md', blockId: 'k', state: 'changed-by-you', action: 'keep-changed' },
      { kind: 'file', path: null, state: 'matching' }], removal: [], files: [{ path: 'docs/a.md', effect: 'replace-file' }] },
    { managementId: 'local.b', identity: 'sha256:b', installState: 'complete', disposition: 'retained', owned: [{ kind: 'file', path: 'b.md', state: 'matching' }], removal: [], files: [] }] });
  // No id, digest or handle, no other project, and no place outside the folder.
  assert.doesNotMatch(JSON.stringify(body), /"id"|handle|reviewDigest|dddd|someone|private|never shown/);
  const made = await calls();
  assert.deepEqual(made.map(row => row[1]), ['list', 'prepareRemoval', 'prepareRemoval', 'list']);
  assert.ok(made.every(([pid, , request]) => pid !== process.pid && request.scope === 'project' && request.target.project === project), 'Core was asked in another process, for the configured folder only.');
  assert.deepEqual(made.slice(1, 3).map(row => row[2].removals), [[{ managementId: 'local.a' }], [{ managementId: 'local.b' }]]);
  for (const body of [{ area: 'changes', action: 'apply', id: session, reviewDigest: 'd'.repeat(64), confirmed: true }, { area: 'changes', action: 'prepare', operation: 'remove', include: ['local.a'] }]) {
    const refused = await call(body, { path: INSTALLED_ROUTE });
    assert.deepEqual([refused.status, refused.body.code], [403, 'MANAGED_PROJECT']);
  }
  assert.equal((await calls()).length, 4, 'A forged Apply reaches no Core call.');
});

test('a folder that changes while it is reviewed is not stated', async t => {
  const { call } = await host(t, { moving: true });
  const { body } = await call({});
  assert.deepEqual(body, { status: 'unavailable', reason: 'The folder changed during the review. Review it again.' });
});

test('a review past its time limit stops, and says so instead of naming a change of the folder', async t => {
  const { call, calls } = await host(t, { limit: 150 });
  const { body } = await call({});
  assert.deepEqual(body, { status: 'unavailable', reason: 'The review took too long and was stopped. Nothing was changed.' });
  assert.equal((await calls()).filter(([, name]) => name === 'prepareRemoval').length, 1);
});

test('a second reading that Core refuses is stated as that', async t => {
  const { call } = await host(t, { unreadable: true });
  assert.deepEqual((await call({})).body, { status: 'unavailable', reason: 'Core refused the second reading.' });
});

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what, message) {
  for (let i = 0; i < 100; i++) { if (await what()) return; await new Promise(done => setTimeout(done, 50)); }
  assert.fail(message);
}

test('a closed request ends its process and frees the review', async t => {
  const { abandon, calls, call } = await host(t, { slow: true });
  const first = abandon();
  await until(async () => (await calls()).length === 2, 'The review process reached Core.');
  const [[pid]] = await calls();
  assert.equal((await call({})).body.reason, 'A different project operation is in progress.');
  first.gone.abort();
  assert.equal(await first.done, 'AbortError');
  await until(() => !alive(pid), 'The process ended with its request.');
  // The next request starts a new process: the review was freed.
  const second = abandon();
  await until(async () => (await calls()).length === 4, 'A second review started.');
  const other = (await calls()).at(-1)[0];
  assert.notEqual(other, pid);
  second.gone.abort();
  await second.done;
  await until(() => !alive(other), 'The second process ended too.');
});

test('a request that is closed before its process starts leaves nothing behind', async t => {
  const { consumer, calls } = await host(t);
  assert.equal((await callServiceAsync(consumer, { op: 'removalReview', project: consumer }, { signal: AbortSignal.abort() })).ok, false);
  assert.deepEqual(await calls(), []);
});

test('no digest and no handle leaves the process that prepared the review', async t => {
  const { consumer, project } = await host(t);
  const answer = await callServiceAsync(consumer, { op: 'removalReview', project });
  assert.equal(answer.reviewed.length, 2);
  assert.deepEqual(Object.keys(answer.reviewed[0].removal.review), ['request', 'scope', 'steps']);
  assert.doesNotMatch(JSON.stringify(answer), /reviewDigest|dddd|handle/);
});

test('what Core cannot read, and what reaches beyond files, is said', () => {
  const project = resolve(tmpdir(), 'reviewed');
  assert.equal(shownRemovals(project, { inventory: { status: 'refused', reason: 'No.' } }).reason, 'No.');
  const entry = { managementId: 'a', change: { identity: 'i' }, members: [] };
  const shown = review => shownRemovals(project, { inventory: { status: 'ok' }, reviewed: [{ entry, removal: { status: 'ok', entries: [], review } }] }).changes[0];
  assert.match(shown({ request: 'removal', scope: 'project', steps: [{ op: 'plugin', effect: 'run-program', commands: [] }] }).beyondFiles, /commands run the client/);
  assert.equal(shown(undefined).beyondFiles, undefined);
  assert.equal(shown(undefined).disposition, 'unavailable');
});

// What Core answers for one change over one file, as observed: its list, its removal and the steps of its review.
const project = resolve(tmpdir(), 'reviewed');
const linesOf = (members, actions, steps) => effectLines(shownRemovals(project, { inventory: { status: 'ok' }, reviewed: [{ entry: { managementId: 'x', change: { identity: 'i' }, members },
  removal: { status: 'ok', entries: [{ managementId: 'x', disposition: 'prepared', members: actions }], review: { request: 'removal', scope: 'project',
    steps: steps.map(([path, effect]) => ({ step: 0, op: 'remove', managementId: 'x', sentence: '', cantPromise: null, effect, path: join(project, path) })) } } }] }).changes[0]);
const row = (kind, path, extra) => ({ kind, path: join(project, path), ...extra });

test('one effect in its place is stated with its own state and action', () => {
  assert.deepEqual(linesOf([row('config-entry', 's.json', { pointer: '/a', state: 'matching' }), row('file', 'a.md', { state: 'missing' }), row('text-block', 'n.md', { blockId: 'k', state: 'generated' })],
    [row('config-entry', 's.json', { pointer: '/a', action: 'restore' }), row('file', 'a.md', { action: 'unregister' }), row('text-block', 'n.md', { action: 'keep-required' })], [['s.json', 'replace-file'], ['a.md', 'already-satisfied']]), [
    'Setting · s.json · key /a · owned by x · as installed · back to its earlier value after removal',
    'File · a.md · owned by x · missing · removal drops its record only',
    'Text block · n.md · block k · owned by x · as installed, beside files that a file browser or runtime made · kept, it is the licence or notice of content that is kept',
    'On removal · s.json · the file is rewritten', 'On removal · a.md · the file does not change']);
});

test('two blocks of one file keep their own states, and no removal action is given to either', () => {
  const blocks = (a, b) => [row('text-block', 'n.md', { blockId: 'a', state: a }), row('text-block', 'n.md', { blockId: 'b', state: b })];
  const act = action => row('text-block', 'n.md', { action });
  assert.deepEqual(linesOf(blocks('matching', 'changed-by-you'), [act('remove'), act('keep-changed')], [['n.md', 'replace-file'], ['n.md', 'already-satisfied']]), [
    'Text block · n.md · block a · owned by x · as installed', 'Text block · n.md · block b · owned by x · changed since it was installed',
    'On removal · Text block · n.md · one or more of them: gone after removal · Core does not say which', 'On removal · Text block · n.md · one or more of them: kept as it is now · Core does not say which',
    'On removal · n.md · the file is rewritten']);
  // Core gives an action that both share once.
  assert.deepEqual(linesOf(blocks('matching', 'matching'), [act('remove')], [['n.md', 'replace-file'], ['n.md', 'remove-file']]).slice(2), [
    'On removal · Text block · n.md · one or more of them: gone after removal · Core does not say which', 'On removal · n.md · the file is deleted']);
  // One recorded block and two actions are not joined either.
  assert.equal(linesOf([row('text-block', 'n.md', { blockId: 'a', state: 'matching' })], [act('remove'), act('keep-changed')], [])[0], 'Text block · n.md · block a · owned by x · as installed');
});

test('two keys of one file are named by Core, and the file takes the strongest effect whatever the order', () => {
  const steps = [['s.json', 'already-satisfied'], ['s.json', 'create-file'], ['s.json', 'replace-file'], ['s.json', 'conflict'], ['s.json', 'remove-file']];
  const expected = { 1: 'does not change', 2: 'is created', 3: 'is rewritten', 4: 'is in conflict', 5: 'is deleted' };
  for (const [count, effect] of Object.entries(expected)) for (const order of [steps.slice(0, count), steps.slice(0, count).reverse()]) assert.deepEqual(linesOf(
    [row('config-entry', 's.json', { pointer: '/a', state: 'matching' }), row('config-entry', 's.json', { pointer: '/b', state: 'changed-by-you' })],
    [row('config-entry', 's.json', { pointer: '/a', action: 'remove' }), row('config-entry', 's.json', { pointer: '/b', action: 'keep-changed' })], order), [
    'Setting · s.json · key /a · owned by x · as installed · gone after removal', 'Setting · s.json · key /b · owned by x · changed since it was installed · kept as it is now',
    'On removal · s.json · the file ' + effect]);
});

test('the hooks of a file are reported together: no state is stated and no action is given to one of them', () => {
  for (const state of ['matching', 'changed-by-you', 'missing']) for (const actions of [['remove'], ['remove', 'keep-changed']]) {
    const lines = linesOf([row('hook-group-member', 'h.json', { state })], actions.map(action => row('hook-group-member', 'h.json', { action })), []);
    assert.deepEqual(lines, ['Hooks · h.json · owned by x · Core reports these together for a file, so no state is stated',
      ...actions.map(action => 'On removal · Hooks · h.json · one or more of them: ' + { remove: 'gone after removal', 'keep-changed': 'kept as it is now' }[action] + ' · Core does not say which')]);
  }
});

test('places outside the folder are never joined, and a change Core states nothing for says so', () => {
  assert.deepEqual(linesOf([row('file', '../private.md', { state: 'matching' })], [row('file', '../other.md', { action: 'remove' })], [['../other.md', 'remove-file']]),
    ['File · outside this folder · owned by x · as installed', 'On removal · File · outside this folder · one or more of them: gone after removal · Core does not say which']);
  assert.deepEqual(linesOf([row('file', 'a.md', { state: 'matching' })], [], []), ['File · a.md · owned by x · as installed', 'On removal · Core states nothing for this change']);
  assert.match(shownRemovals(project, { inventory: { status: 'changed' } }).reason, /changed during the review/);
});
