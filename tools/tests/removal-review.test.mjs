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
import { effectText } from '../../src/approved/removal-review.js';

const session = '00000000-0000-4000-8000-000000000000';

// A stand-in Core with two authored changes and one Catalog install. Every call is logged, because the review has its own process.
async function host(t, { managed = true, administrator = async () => true, configured = true } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'aih-removal-review-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const consumer = join(base, 'consumer'), project = join(base, 'project'), log = join(base, 'calls.log');
  await mkdir(consumer);
  await mkdir(project);
  await cp(fileURLToPath(new URL('../service', import.meta.url)), join(consumer, 'service'), { recursive: true });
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
export async function list(request) { log('list', request);
  return { status: 'ok', observation: 'complete', entries: [
    { managementId: 'local.a', change: { identity: 'sha256:a' }, installState: 'complete', claims: [{ cli: 'x', project: 'C:/someone/else' }], members: [
      { kind: 'file', path: at(request, 'docs', 'a.md'), state: 'matching', secret: 'never shown' },
      { kind: 'text-block', path: at(request, 'n.md'), blockId: 'k', state: 'changed-by-you' },
      { kind: 'file', path: join(request.target.project, '..', 'elsewhere', 'private.md'), state: 'matching' }] },
    { managementId: 'local.b', change: { identity: 'sha256:b' }, installState: 'complete', members: [{ kind: 'file', path: at(request, 'b.md'), state: 'matching' }] },
    { managementId: 'framework.skill.c', items: [], installState: 'complete', members: [{ kind: 'file', path: at(request, 'c.md'), state: 'matching' }] }] }; }
export async function prepareRemoval(request) { log('prepareRemoval', request);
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
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { call, calls, project };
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
    { managementId: 'local.a', identity: 'sha256:a', installState: 'complete', disposition: 'prepared', members: [
      { kind: 'file', path: 'docs/a.md', state: 'matching', action: 'restore', file: 'replace-file' },
      { kind: 'text-block', path: 'n.md', blockId: 'k', state: 'changed-by-you', action: 'keep-changed' },
      { kind: 'file', path: null, state: 'matching' }] },
    { managementId: 'local.b', identity: 'sha256:b', installState: 'complete', disposition: 'retained', members: [{ kind: 'file', path: 'b.md', state: 'matching' }] }] });
  // No id, digest or handle, no other project, and no place outside the folder.
  assert.doesNotMatch(JSON.stringify(body), /"id"|handle|reviewDigest|dddd|someone|private|never shown/);
  const made = await calls();
  assert.deepEqual(made.map(row => row[1]), ['list', 'prepareRemoval', 'prepareRemoval']);
  assert.ok(made.every(([pid, , request]) => pid !== process.pid && request.scope === 'project' && request.target.project === project), 'Core was asked in another process, for the configured folder only.');
  assert.deepEqual(made.slice(1).map(row => row[2].removals), [[{ managementId: 'local.a' }], [{ managementId: 'local.b' }]]);
  for (const body of [{ area: 'changes', action: 'apply', id: session, reviewDigest: 'd'.repeat(64), confirmed: true }, { area: 'changes', action: 'prepare', operation: 'remove', include: ['local.a'] }]) {
    const refused = await call(body, { path: INSTALLED_ROUTE });
    assert.deepEqual([refused.status, refused.body.code], [403, 'MANAGED_PROJECT']);
  }
  assert.equal((await calls()).length, 3, 'A forged Apply reaches no Core call.');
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

test('the page names the kind, place, owner, state and removal of an effect', () => {
  assert.equal(effectText({ kind: 'config-entry', path: 's.json', pointer: '/a', state: 'matching', action: 'restore', file: 'replace-file' }, 'local.a'),
    'Setting · s.json · key /a · owned by local.a · as installed · removal gives back the value that was there before · the rest of the file stays');
  assert.equal(effectText({ kind: 'file', path: 'a.md', state: 'matching', action: 'restore', file: 'replace-file' }, 'x'),
    'File · a.md · owned by x · as installed · removal gives back the value that was there before · the file stays with its earlier content');
  assert.equal(effectText({ kind: 'text-block', path: null, blockId: 'k' }, 'x'), 'Text block · outside this folder · block k · owned by x · state not reported · removal does not touch it');
});
