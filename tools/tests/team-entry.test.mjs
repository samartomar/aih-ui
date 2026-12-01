import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { endpointAccess } from '../server/api-access.mjs';
import { createTeamEntry, launchFolder } from '../server/team-entry.mjs';

const destination = { repository: 'test-org/policies', baseBranch: 'main', policyPath: '.aih/organization.json', profilesDirectory: 'team' };

async function host(t, { push = true, login = 'owner', target = destination, root } = {}) {
  const account = { push, login, id: login.length, readable: true };
  const directory = await mkdtemp(join(root, 'entry-')), home = join(root, 'home');
  await mkdir(home, { recursive: true });
  let time = 1_800_000_000_000;
  const entry = createTeamEntry({ directory, home: () => home, sharedInvitations: join(root, 'shared'), now: () => time, enterpriseGithub: { destination: target, access: async () => {
    if (!account.readable) throw Error('no access');
    return { identity: { login: account.login, id: account.id }, canPropose: account.push };
  } } });
  await entry.ready?.();
  const launchFile = join(await launchFolder(directory, home), 'launch-code.txt');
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
  const launchCode = () => readFile(launchFile, 'utf8').then(text => text.trim(), () => undefined);
  const signIn = async (role, headers) => call('/api/team-entry/sign-in', { role, launchCode: await launchCode() }, headers);
  return { account, call, launchCode, signIn, directory, home, launchFile, entry: (name, body, headers) => call('/api/team-entry/' + name, body, headers), data: headers => call('/api/enterprise/github/policy', undefined, headers), later: ms => { time += ms; } };
}

async function root(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'aih-team-entry-')));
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
  const session = cookieOf(await member.signIn('enterprise'));
  assert.equal((await member.call('/api/enterprise/github/preview', {}, session)).status, 403);
  assert.equal((await member.signIn('admin')).status, 403);
  member.account.readable = false;
  assert.equal((await member.signIn('enterprise')).status, 503);
  member.later(31_000);
  assert.equal((await member.data(session)).status, 503);
  Object.assign(member.account, { readable: true, id: 99 });
  assert.equal((await member.data(session)).status, 401);
});

test('sign-out ends the session on the server and closes every team endpoint', async t => {
  const admin = await host(t, { root: await root(t) });
  assert.equal((await admin.data()).status, 200, 'The configured account opens the host until someone signs out.');
  const session = cookieOf(await admin.signIn('admin'));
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
  const session = cookieOf(await member.signIn('enterprise'));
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
  assert.equal((await admin.signIn('admin')).status, 200, 'GitHub sign-in does not depend on invitations.');
  admin.later(15 * 60 * 1000 + 1);
  assert.equal((await admin.entry('accept', { code, confirmed: true })).status, 200);
});

test('a host keeps a bounded number of sessions and replaces the oldest', async t => {
  const admin = await host(t, { root: await root(t) });
  const sessions = [];
  for (let count = 0; count < 33; count++) sessions.push(cookieOf(await admin.signIn('admin')));
  assert.deepEqual([(await admin.data(sessions[0])).status, (await admin.data(sessions[1])).status, (await admin.data(sessions[32])).status], [401, 200, 200]);
});

test('signing in needs the one-use launch code, which the host never sends', async t => {
  const admin = await host(t, { root: await root(t) });
  for (const role of ['admin', 'enterprise']) {
    const refused = await admin.entry('sign-in', { role });
    assert.deepEqual([refused.status, refused.body.code, refused.cookie], [403, 'LAUNCH_CODE_REQUIRED', null], role);
    assert.equal((await admin.entry('sign-in', { role, launchCode: 'A'.repeat(43) })).status, 403);
  }
  assert.equal((await admin.data()).status, 200, 'A refused sign-in leaves a host that has no sessions as it was.');
  const code = await admin.launchCode();
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  const answers = await Promise.all([1, 2, 3].map(() => admin.entry('sign-in', { role: 'admin', launchCode: code })));
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 403, 403], 'One code opens one session.');
  const next = await admin.launchCode();
  assert.notEqual(next, code);
  for (const answer of [...answers, await admin.entry('state', undefined, cookieOf(answers.find(row => row.status === 200)))]) {
    assert.equal(JSON.stringify(answer).includes(code) || JSON.stringify(answer).includes(next), false);
  }
});

test('an enterprise invitation or session cannot become an administrator', async t => {
  const shared = await root(t), admin = await host(t, { root: shared });
  const { body: { code } } = await admin.entry('invite', invitation);
  const session = cookieOf(await admin.entry('accept', { code, confirmed: true }));
  assert.equal((await admin.entry('sign-in', { role: 'admin' }, session)).status, 403);
  assert.equal((await admin.call('/api/enterprise/github/preview', {}, session)).status, 403);
  assert.equal((await admin.entry('invite', { ...invitation, role: 'admin' }, session)).status, 403);
});

test('the launch code lives in the account home, apart from the other state, and is never reached through a link', async t => {
  const shared = await root(t), one = await host(t, { root: shared }), two = await host(t, { root: shared });
  assert.ok(one.launchFile.startsWith(join(shared, 'home', '.aih-ui')) && one.launchFile !== two.launchFile, 'one folder for each host');
  assert.match(await one.launchCode(), /^[A-Za-z0-9_-]{43}$/);
  const cookie = cookieOf(await one.signIn('admin'));
  assert.equal((await one.entry('state', undefined, cookie)).body.status, 'signed-in');
  assert.deepEqual(await readdir(one.directory), ['state.json'], 'nothing of the code beside the other state');
  assert.deepEqual(await readdir(join(one.launchFile, '..')), ['launch-code.txt'], 'no other file stays');
  if (process.platform !== 'win32') for (const [path, mode] of [[one.launchFile, 0o600], [join(one.launchFile, '..'), 0o700], [join(shared, 'home', '.aih-ui'), 0o700]]) assert.equal((await stat(path)).mode & 0o777, mode);
  const github = { destination, access: async () => ({ identity: { login: 'owner', id: 5 }, canPropose: true }) };
  const start = (directory, home) => createTeamEntry({ directory, home, sharedInvitations: join(shared, 'shared'), enterpriseGithub: github });
  const outside = join(shared, 'outside'), home = name => join(shared, name), link = (target, path) => symlink(target, path, 'junction');
  await mkdir(outside);
  const cases = {
    'a linked settings folder': async path => { await mkdir(path); await link(outside, join(path, '.aih-ui')); },
    'a linked host folder': async (path, directory) => { await mkdir(path); await rm(await launchFolder(directory, path), { recursive: true }); await link(outside, join(path, '.aih-ui', (await launchFolderName(directory)))); },
    'a file in its place': async path => { await mkdir(path); await writeFile(join(path, '.aih-ui'), 'x'); },
    'no home': async () => {}, 'a file for a home': async path => writeFile(path, 'x'),
  };
  const launchFolderName = async directory => { const probe = join(shared, 'probe-' + Math.random()); await mkdir(probe); return (await launchFolder(directory, probe)).split(/[\\/]/).at(-1); };
  let count = 0;
  for (const [label, prepare] of Object.entries(cases)) {
    const directory = join(shared, 'state-' + ++count), path = home('home-' + count), used = await prepare(path, directory) ?? path;
    const entry = start(directory, () => used);
    assert.equal(await entry.ready(), null, label + ': the host starts and names no file');
    assert.deepEqual((await readdir(outside, { recursive: true })).filter(name => /launch|aih/.test(name)), [], label);
    for (const role of ['admin', 'enterprise']) assert.equal(await signs(entry, role, 'A'.repeat(43)), 403, label);
  }
  for (const bad of [() => undefined, () => '', () => 'relative', () => '.', () => { throw Error('no home'); }]) assert.equal(await start(join(shared, 'state-bad'), bad).ready(), null);
  // A home that is itself reached through a link, as some systems arrange it, is resolved first.
  const realHome = join(shared, 'real-home'), linkedHome = join(shared, 'linked-home'), linkedState = join(shared, 'state-linked');
  await mkdir(join(realHome, 'inner'), { recursive: true }); await link(realHome, linkedHome);
  for (const [used, real] of [[linkedHome, realHome], [join(linkedHome, 'inner'), join(realHome, 'inner')]]) {
    const file = await start(linkedState, () => used).ready();
    assert.equal(file, join(await launchFolder(linkedState, real), 'launch-code.txt'));
    assert.match((await readFile(file, 'utf8')).trim(), /^[A-Za-z0-9_-]{43}$/);
  }
  // A folder replaced by a link after the start: the next code is not written there, and nobody can sign in.
  const later = await host(t, { root: shared }), code = await later.launchCode(), folder = join(later.launchFile, '..');
  await rename(folder, folder + '-before'); await link(outside, folder);
  await later.entry('sign-in', { role: 'admin', launchCode: code });
  assert.deepEqual(await readdir(outside, { recursive: true }).then(names => names.filter(name => /launch/.test(name))), []);
  assert.equal((await later.entry('sign-in', { role: 'admin', launchCode: code })).status, 403, 'the used code is dead');
});

async function signs(entry, role, launchCode) {
  const server = createServer((request, response) => entry.handle(request, response, '/api/team-entry/sign-in'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { status } = await fetch(origin, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ role, launchCode }) });
  server.closeAllConnections(); server.close();
  return status;
}

test('the administrator role needs the launch code on every host, whatever the invitation file says', async t => {
  const shared = await root(t), admin = await host(t, { root: shared }), store = join(shared, 'shared');
  const first = (await admin.entry('invite', { ...invitation, role: 'admin' })).body.code;
  assert.equal((await admin.entry('inspect', { code: first })).body.launchCode, true);
  assert.equal((await admin.entry('accept', { code: first, confirmed: true })).body.code, 'LAUNCH_CODE_REQUIRED');
  const owner = cookieOf(await admin.signIn('admin'));
  const issued = (await admin.entry('invite', { ...invitation, role: 'admin' }, owner)).body.code;
  const member = await admin.entry('invite', invitation, owner);
  assert.equal((await admin.entry('inspect', { code: member.body.code })).body.launchCode, false);
  const session = cookieOf(await admin.entry('accept', { code: member.body.code, confirmed: true }));
  for (const headers of [{}, session, owner]) assert.equal((await admin.entry('accept', { code: issued, confirmed: true }, headers)).status, 403, 'An administrator session wrote it.');
  // The host is administered and signed out. Another account with write access to the folder plants an invitation.
  await admin.entry('sign-out', {}, owner);
  const id = '11111111-2222-4333-8444-555555555555', secret = 'P'.repeat(43);
  const { hash, ...model } = JSON.parse(await readFile(join(store, issued.split('.')[0] + '.json'), 'utf8'));
  await writeFile(join(store, id + '.json'), JSON.stringify({ ...model, id, hash: createHash('sha256').update(secret).digest('hex'), role: 'admin',
    issued: 'administrator-session', administered: true, launchCode: true }));
  for (const launchCode of [undefined, '', secret, 'A'.repeat(43), true]) {
    const planted = await admin.entry('accept', { code: id + '.' + secret, confirmed: true, launchCode });
    assert.deepEqual([planted.status, planted.body.code, planted.cookie], [403, 'LAUNCH_CODE_REQUIRED', null]);
  }
  assert.equal((await readdir(store)).includes(id + '.json'), true, 'A refused invitation stays unspent.');
  const entered = await admin.entry('accept', { code: issued, confirmed: true, launchCode: await admin.launchCode() });
  assert.equal(entered.body.role, 'admin');
  assert.equal((await admin.call('/api/enterprise/github/preview', {}, cookieOf(entered))).status, 200);
  const fresh = await host(t, { root: shared });
  const second = (await admin.entry('invite', { ...invitation, role: 'admin' }, cookieOf(entered))).body.code;
  assert.equal((await fresh.entry('accept', { code: second, confirmed: true, launchCode: await admin.launchCode() })).status, 403, 'Another host’s code does not count.');
  assert.equal((await fresh.entry('accept', { code: second, confirmed: true, launchCode: await fresh.launchCode() })).body.role, 'admin');
});

test('expired invitations are removed and an administrator can remove an open one', async t => {
  const shared = await root(t), admin = await host(t, { root: shared }), store = join(shared, 'shared');
  for (let count = 0; count < 100; count++) assert.equal((await admin.entry('invite', { ...invitation, hours: 1 })).status, 200);
  assert.equal((await admin.entry('invite', invitation)).status, 429);
  admin.later(61 * 60 * 1000);
  const { body: { code } } = await admin.entry('invite', invitation);
  assert.equal((await readdir(store)).length, 1, 'Expired invitations no longer count.');
  const listed = await admin.entry('invitations');
  assert.deepEqual(listed.body.invitations.map(row => row.id), [code.split('.')[0]]);
  assert.equal(JSON.stringify(listed.body).includes(code.split('.')[1]), false);
  assert.equal((await admin.entry('revoke', { id: '../../state' })).status, 400);
  assert.equal((await admin.entry('revoke', { id: code.split('.')[0] })).body.status, 'removed');
  assert.equal((await admin.entry('inspect', { code })).status, 403);
  const member = await host(t, { root: shared, push: false, login: 'member' });
  for (const name of ['invitations', 'revoke']) assert.equal((await member.entry(name, name === 'revoke' ? { id: code.split('.')[0] } : undefined)).status, 403, name);
});

test('guessing at one invitation or at none does not block another', async t => {
  const admin = await host(t, { root: await root(t) });
  const [first, second] = [(await admin.entry('invite', invitation)).body.code, (await admin.entry('invite', invitation)).body.code];
  for (let count = 0; count < 12; count++) {
    await admin.entry('inspect', { code: first.slice(0, 37) + 'A'.repeat(43) });
    await admin.entry('inspect', { code: '00000000-0000-4000-8000-000000000000.' + 'A'.repeat(43) });
  }
  assert.equal((await admin.entry('inspect', { code: first })).status, 429);
  assert.equal((await admin.entry('inspect', { code: second })).status, 200);
});

test('a malformed login or a planted invitation is refused, never a host failure', async t => {
  const shared = await root(t), admin = await host(t, { root: shared }), store = join(shared, 'shared');
  assert.equal((await admin.entry('invite', { ...invitation, login: ['owner'] })).status, 400);
  const { body: { code } } = await admin.entry('invite', invitation);
  const [id] = code.split('.'), path = join(store, id + '.json'), value = JSON.parse(await readFile(path, 'utf8'));
  for (const change of [{ createdBy: undefined }, { login: ['owner'] }, { createdBy: 'owner' }, { expires: '9' }, { organization: 1 }]) {
    await writeFile(path, JSON.stringify({ ...value, ...change }));
    for (const [name, body] of [['inspect', { code }], ['accept', { code, confirmed: true }]]) {
      const answer = await admin.entry(name, body);
      assert.ok([403, 429].includes(answer.status), JSON.stringify([change, answer.body]));
    }
    admin.later(16 * 60 * 1000);
  }
});
