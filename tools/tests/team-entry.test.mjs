import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { endpointAccess } from '../server/api-access.mjs';
import { createTeamEntry } from '../server/team-entry.mjs';

const destination = { repository: 'test-org/policies', baseBranch: 'main', policyPath: '.aih/organization.json', profilesDirectory: 'team' };

async function host(t, { push = true, login = 'owner', target = destination, root } = {}) {
  const account = { push, login, id: login.length, readable: true };
  const directory = await mkdtemp(join(root, 'entry-'));
  let time = 1_800_000_000_000;
  const entry = createTeamEntry({ directory, sharedInvitations: join(root, 'shared'), now: () => time, enterpriseGithub: { destination: target, access: async () => {
    if (!account.readable) throw Error('no access');
    return { identity: { login: account.login, id: account.id }, canPropose: account.push };
  } } });
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://x');
    if (!await entry.handle(request, response, pathname)) response.end('{"status":"team data"}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => {
    const response = await fetch(origin + path, body === undefined ? { headers } : { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json', ...headers } });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  };
  return { account, call, entry: (name, body, headers) => call('/api/team-entry/' + name, body, headers), data: headers => call('/api/enterprise/github/policy', undefined, headers), later: ms => { time += ms; } };
}

async function root(t) {
  const path = await mkdtemp(join(tmpdir(), 'aih-team-entry-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
const cookieOf = answer => ({ cookie: answer.cookie.split(';')[0] });
const invitation = { organization: 'Test Org', role: 'enterprise' };

test('an invitation is single use across hosts and only its hash is kept', async t => {
  const shared = await root(t), admin = await host(t, { root: shared }), member = await host(t, { root: shared, push: false, login: 'member' });
  const { body: { code, invitation: shown } } = await admin.entry('invite', invitation);
  assert.deepEqual([shown.organization, shown.role, shown.invitedBy], ['Test Org', 'enterprise', 'owner']);
  const [id, secret] = code.split('.');
  const stored = await readFile(join(shared, 'shared', id + '.json'), 'utf8');
  assert.equal(stored.includes(secret), false);
  assert.ok(stored.includes(createHash('sha256').update(secret).digest('hex')));
  const answers = await Promise.all([1, 2, 3].map(() => member.entry('accept', { code, confirmed: true })));
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 403, 403]);
  assert.deepEqual((await readdir(join(shared, 'shared'))).map(name => name.split('.').at(-1)), ['used']);
  const accepted = answers.find(answer => answer.status === 200);
  assert.match(accepted.cookie, /HttpOnly; SameSite=Strict/);
  assert.equal(JSON.stringify(accepted.body).includes(secret), false);
  assert.equal((await member.data(cookieOf(accepted))).status, 200);
  assert.equal((await member.data()).status, 401);
});

test('expired, forged, misdirected and unconfirmed invitations are refused and stay unspent', async t => {
  const shared = await root(t), admin = await host(t, { root: shared });
  const other = await host(t, { root: shared, target: { ...destination, repository: 'other/policies' } });
  const { body: { code } } = await admin.entry('invite', invitation);
  assert.equal((await other.entry('accept', { code, confirmed: true })).status, 403);
  assert.equal((await admin.entry('accept', { code })).status, 400);
  assert.equal((await admin.entry('inspect', { code: code.slice(0, 37) + 'A'.repeat(43) })).status, 403);
  assert.equal((await admin.entry('inspect', { code: '../../settings.' + 'A'.repeat(43) })).status, 403);
  assert.equal((await admin.entry('inspect', { code })).status, 200);
  admin.later(25 * 60 * 60 * 1000);
  assert.equal((await admin.entry('accept', { code, confirmed: true })).status, 403);
});

test('an invitation and a session grant no more than GitHub verifies', async t => {
  const shared = await root(t), admin = await host(t, { root: shared }), member = await host(t, { root: shared, push: false, login: 'member' });
  const publishing = await admin.entry('invite', { ...invitation, role: 'admin' });
  assert.equal((await member.entry('accept', { code: publishing.body.code, confirmed: true })).status, 403);
  assert.equal((await member.entry('invite', invitation)).status, 403);
  const named = await admin.entry('invite', { ...invitation, login: 'someone-else' });
  assert.equal((await member.entry('accept', { code: named.body.code, confirmed: true })).status, 403);
  const session = cookieOf(await member.entry('sign-in', { role: 'enterprise' }));
  assert.equal((await member.call('/api/enterprise/github/preview', {}, session)).status, 403);
  assert.equal((await member.entry('sign-in', { role: 'admin' })).status, 403);
  member.account.readable = false;
  assert.equal((await member.entry('sign-in', { role: 'enterprise' })).status, 503);
  member.later(31_000);
  assert.equal((await member.data(session)).status, 503);
  Object.assign(member.account, { readable: true, id: 99 });
  assert.equal((await member.data(session)).status, 401);
});

test('sign-out ends the session on the server and closes every team endpoint', async t => {
  const admin = await host(t, { root: await root(t) });
  assert.equal((await admin.data()).status, 200, 'The configured account opens the host until someone signs out.');
  const session = cookieOf(await admin.entry('sign-in', { role: 'admin' }));
  assert.equal((await admin.entry('sign-out', {}, session)).body.status, 'signed-out');
  for (const path of [...endpointAccess.keys(), '/api/unlisted', '/api/approved-enterprise-unlisted'].filter(path => !path.startsWith('/api/team-entry/') && !path.endsWith('/config'))) {
    for (const body of [undefined, {}]) assert.equal((await admin.call(path, body, session)).status, 401, path);
  }
  const config = await admin.call('/api/enterprise/github/config', undefined, session);
  assert.deepEqual([config.body.status, config.body.destination, config.body.identity], ['signed-out', undefined, undefined]);
  assert.equal((await admin.entry('state')).body.status, 'signed-out');
  assert.equal((await admin.entry('sign-out', {}, { origin: 'http://evil.invalid' })).status, 403);
});

test('an enterprise session is refused at every administrator endpoint, listed or not', async t => {
  const member = await host(t, { root: await root(t), push: true });
  const session = cookieOf(await member.entry('sign-in', { role: 'enterprise' }));
  for (const [path, access] of [...endpointAccess, ['/api/unlisted', 'admin']]) {
    if (path.startsWith('/api/team-entry/')) continue;
    assert.equal((await member.call(path, {}, session)).status, access === 'member' ? 200 : 403, path);
    assert.equal((await member.call(path, undefined, session)).status, access === 'admin' ? 403 : 200, path);
  }
  assert.equal((await member.entry('invite', invitation, session)).status, 403);
});

test('guesses are bounded across inspect and accept, and a valid code does not use up the limit', async t => {
  const admin = await host(t, { root: await root(t) });
  const { body: { code } } = await admin.entry('invite', invitation);
  for (let count = 0; count < 15; count++) assert.equal((await admin.entry('inspect', { code })).status, 200);
  const guess = code.slice(0, 37) + 'A'.repeat(43);
  const answers = await Promise.all(Array.from({ length: 16 }, (_, index) => admin.entry(index % 2 ? 'inspect' : 'accept', { code: guess, confirmed: true })));
  assert.deepEqual([403, 429].map(status => answers.filter(answer => answer.status === status).length), [10, 6]);
  assert.equal((await admin.entry('accept', { code, confirmed: true })).status, 429);
  assert.equal((await admin.entry('sign-in', { role: 'admin' })).status, 200, 'GitHub sign-in does not depend on invitations.');
  admin.later(15 * 60 * 1000 + 1);
  assert.equal((await admin.entry('accept', { code, confirmed: true })).status, 200);
});

test('a host keeps a bounded number of sessions and replaces the oldest', async t => {
  const admin = await host(t, { root: await root(t) });
  const sessions = [];
  for (let count = 0; count < 33; count++) sessions.push(cookieOf(await admin.entry('sign-in', { role: 'admin' })));
  assert.deepEqual([(await admin.data(sessions[0])).status, (await admin.data(sessions[1])).status, (await admin.data(sessions[32])).status], [401, 200, 200]);
});
