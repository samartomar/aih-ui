import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createInstalledRoutes, INSTALLED_ROUTE } from '../server/installed-routes.mjs';
import { createInstalledStore } from '../server/installed-maintenance.mjs';

async function host(t, managed, context = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'aih-installed-routes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const routes = createInstalledRoutes({ consumer: directory, project: directory, managed, stateDirectory: directory, ...context });
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (!(await routes.handle(request, response, path))) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (body, headers = {}, method = 'POST') => {
    const response = await fetch(origin + INSTALLED_ROUTE, { method, headers: { origin, 'content-type': 'application/json', ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined });
    return { status: response.status, payload: await response.json() };
  };
  return { call, origin, directory };
}

test('installed-state requests must come from the Workbench page itself', async t => {
  const { call, origin } = await host(t, false);
  assert.equal((await call({ area: 'maintenance', action: 'overview' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call({}, {}, 'GET')).status, 405);
  const response = await fetch(origin + INSTALLED_ROUTE, { method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(response.status, 405);
  assert.equal((await call({ area: 'nothing' })).status, 400);
});

test('a host that takes its authority from an organization policy never prepares or applies authored changes', async t => {
  const { call } = await host(t, true);
  const session = '00000000-0000-4000-8000-000000000000';
  for (const action of ['prepare', 'apply', 'cancel']) {
    const refused = await call({ area: 'changes', action, id: session, reviewDigest: 'a'.repeat(64) }, { 'x-aih-client': session });
    assert.equal(refused.status, 403);
    assert.equal(refused.payload.code, 'MANAGED_PROJECT');
  }
});

test('an authored change needs a Workbench review session', async t => {
  const { call } = await host(t, false);
  assert.equal((await call({ area: 'changes', action: 'prepare' })).status, 400);
});

test('an administrator session cannot prepare or apply interrupted project recovery', async t => {
  const { call, directory } = await host(t, true, { role: () => 'admin' });
  const headers = { 'x-aih-client': '00000000-0000-4000-8000-000000000000' };
  for (const action of ['prepare', 'apply']) {
    const refused = await call({ area: 'recovery', action, binding: directory, managementId: 'managed-note', operation: 'remove', scope: 'project', role: 'enterprise' }, headers);
    assert.equal(refused.status, 403);
    assert.match(refused.payload.reason, /Enterprise User/);
  }
});

test('kept choices are written once per project and survive a new store', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'aih-installed-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = createInstalledStore(directory);
  await first.update('/project/a', state => { state.decisions.push({ id: 'decision-1' }); return state; });
  await first.update('/project/b', state => { state.decisions.push({ id: 'decision-2' }); return state; });
  const second = createInstalledStore(directory);
  assert.deepEqual((await second.project('/project/a')).decisions, [{ id: 'decision-1' }]);
  assert.deepEqual((await second.project('/project/b')).decisions, [{ id: 'decision-2' }]);
  assert.deepEqual((await second.project('/project/c')).decisions, []);
  const none = createInstalledStore(undefined);
  await assert.rejects(none.update('/project/a', state => state));
});
