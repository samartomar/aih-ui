import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { permitted } from './api-access.mjs';
import { jsonBody, sameOrigin, sendJson } from './catalog-sets.mjs';

const PREFIX = '/api/team-entry/';
const CONFIG = '/api/enterprise/github/config';
const SESSION_FOR = 8 * 60 * 60 * 1000;
const RECHECK_AFTER = 30 * 1000;
const inviteId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const codeIs = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;
const MAX_SESSIONS = 32;
const MAX_ATTEMPTS = 10;
const MAX_LIMITED = 1000;
const ATTEMPTS_FOR = 15 * 60 * 1000;
const MAX_INVITATIONS = 100;
const closed = 'Sign in to open this organization workspace.';
const hashOf = value => createHash('sha256').update(value).digest();
const roleIs = value => value === 'admin' || value === 'enterprise';
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\0-\x1f]/.test(value);
const refused = (message, status = 403) => Object.assign(Error(message), { entryStatus: status });

const launchRequired = 'Enter the launch code this host wrote for its operator. The host prints where it is when it starts.';
const loginIs = value => typeof value === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value);
const invitationIs = record => text(record?.organization, 100) && roleIs(record.role) && Number.isSafeInteger(record.expires) &&
  typeof record.destination === 'string' && text(record.createdBy?.login, 100) && (record.login === undefined || loginIs(record.login));

/**
 * The private folder of one host's launch code: in the home of the account that runs it, apart from the checkout, whose files
 * other accounts may read. The home itself may be reached through a link, as some systems arrange it. Nothing below it may.
 */
export async function launchFolder(directory, home) {
  if (typeof home !== 'string' || !isAbsolute(home)) throw Error('home');
  const name = resolve(directory), key = process.platform === 'win32' ? name.toLowerCase() : name;
  const base = await realpath(home), folder = join(base, '.aih-ui', hashOf(key).toString('hex').slice(0, 32));
  for (const path of [join(base, '.aih-ui'), folder]) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(path)).isDirectory()) throw Error('link');
    // Windows keeps the home's own permissions. Elsewhere only the account's own folder can be closed to others.
    if (process.platform !== 'win32') await chmod(path, 0o700);
  }
  return folder;
}

/**
 * Entry to one configured organization. Every session is granted by the GitHub identity this host verifies: an
 * invitation names the organization and role a person was asked to use and never adds access. Session and invitation
 * secrets are random, reach the browser once, and only their SHA-256 is kept here.
 *
 * The host's GitHub account does not identify who is calling, so signing in, and every administrator session, also need
 * the one-use launch code in a private folder of this account's home. The host never sends it: the operator types it. An invitation file
 * may be written by another account, so it names a role and never proves one.
 */
export function createTeamEntry({ enterpriseGithub, directory, sharedInvitations,
  invitations = process.env.AIH_WORKBENCH_INVITATIONS, home = homedir, now = Date.now }) {
  const store = invitations || sharedInvitations || join(directory, 'invitations');
  if (!isAbsolute(store)) throw Error('AIH_WORKBENCH_INVITATIONS must be an absolute directory.');
  const statePath = join(directory, 'state.json');
  const sessions = new Map();
  const destination = enterpriseGithub?.destination;
  const destinationKey = destination && JSON.stringify([destination.repository.toLowerCase(), destination.baseBranch, destination.policyPath]);
  const limited = new Map();
  let state, launch, launching = Promise.resolve();

  // A host opens with its configured GitHub account until someone signs out. From then on every page needs a session.
  async function saved() {
    if (!state) {
      try {
        const value = JSON.parse(await readFile(statePath, 'utf8'));
        state = { sessionRequired: value.sessionRequired === true };
      } catch (error) { state = { sessionRequired: error.code !== 'ENOENT' }; }
    }
    return state;
  }
  const sessionRequired = async () => (await saved()).sessionRequired;
  async function requireSessions() {
    state = { sessionRequired: true };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(statePath, JSON.stringify(state) + '\n', { mode: 0o600 });
  }

  // A new launch code replaces the earlier one at every start and after every use.
  async function writeLaunchCode() {
    const code = randomBytes(32).toString('base64url'), launchPath = join(await launchFolder(directory, home()), 'launch-code.txt');
    const next = launchPath + '.' + randomUUID();
    await writeFile(next, code + '\n', { flag: 'wx', mode: 0o600 });
    await rename(next, launchPath);
    launch = hashOf(code);
    return launchPath;
  }
  async function ready() {
    if (!destination) return null;
    // Without a code nobody can sign in. The host still starts.
    return writeLaunchCode().catch(() => null);
  }
  // Uses are taken in turn, so one code opens one session.
  function useLaunchCode(given, task) {
    const run = launching.then(async () => {
      if (typeof given !== 'string' || given.length > 200 || !launch || !timingSafeEqual(launch, hashOf(given.trim()))) {
        throw Object.assign(refused(launchRequired), { entryCode: 'LAUNCH_CODE_REQUIRED' });
      }
      const value = await task();
      launch = undefined;
      await writeLaunchCode();
      return value;
    });
    launching = run.catch(() => {});
    return run;
  }

  const cookieName = request => 'aih-workbench-' + request.socket.localPort;
  function presented(request) {
    const prefix = cookieName(request) + '=';
    const cookie = (request.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
    const value = cookie?.slice(prefix.length);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? hashOf(value) : null;
  }
  function sessionOf(request) {
    const given = presented(request);
    if (!given) return null;
    let found = null;
    for (const [key, session] of sessions) {
      if (session.expires <= now()) sessions.delete(key);
      else if (timingSafeEqual(session.hash, given)) found = session;
    }
    return found;
  }

  // Asks GitHub who this host is signed in as and what that account may do, then bounds the role by it.
  async function verified(role) {
    if (!destination) throw refused('This host has no organization repository configured.', 503);
    let access;
    try { access = await enterpriseGithub.access(); }
    catch { throw refused('GitHub could not verify the configured account and repository access.', 503); }
    if (role === 'admin' && !access.canPropose) throw refused('The configured GitHub account has no publishing access to this organization repository.');
    return access;
  }
  async function current(request) {
    const session = sessionOf(request);
    if (!session) return null;
    if (now() - session.checked > RECHECK_AFTER) {
      const { identity, canPropose } = await verified('enterprise');
      if (identity.id !== session.identity.id || session.role === 'admin' && !canPropose) {
        sessions.delete(session.id);
        return null;
      }
      session.checked = now();
    }
    return session;
  }
  function grant(request, response, access, role) {
    const secret = randomBytes(32).toString('base64url');
    const session = { id: randomUUID(), hash: hashOf(secret), identity: access.identity, role, expires: now() + SESSION_FOR, checked: now() };
    const previous = sessionOf(request);
    if (previous) sessions.delete(previous.id);
    for (const [key, entry] of sessions) if (entry.expires <= now()) sessions.delete(key);
    // Sessions are kept in the order they were granted. A new one replaces the oldest at the limit.
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    sessions.set(session.id, session);
    return { 'set-cookie': cookieName(request) + '=' + secret + '; Path=/api; HttpOnly; SameSite=Strict; Max-Age=' + SESSION_FOR / 1000 };
  }

  async function memberNow(request) {
    const session = await current(request);
    if (session) return session.role === 'enterprise';
    if (presented(request) || await sessionRequired()) return false;
    return (await verified('enterprise')).canPropose === false;
  }

  const filed = id => join(store, id + '.json');
  const spentAt = id => join(store, id + '.used');
  async function readInvitation(code) {
    const [, id, secret] = codeIs.exec(typeof code === 'string' ? code.trim() : '') ?? [];
    const failed = refused('This invitation is not valid. Ask an administrator for a new one.');
    if (!id || !inviteId.test(id)) throw failed;
    let record;
    if (await stat(spentAt(id)).then(() => true, error => error.code !== 'ENOENT')) throw failed;
    try { record = JSON.parse(await readFile(filed(id), 'utf8')); } catch { throw failed; }
    if (!record || typeof record !== 'object') throw failed;
    const expected = Buffer.from(typeof record.hash === 'string' ? record.hash : '', 'hex');
    if (record.id !== id || expected.length !== 32 || !timingSafeEqual(expected, hashOf(secret)) || !invitationIs(record)) throw failed;
    if (!(record.expires > now())) throw refused('This invitation expired. Ask an administrator for a new one.');
    if (record.destination !== destinationKey) throw refused('This invitation belongs to a different organization repository. Open the Workbench configured for it.');
    return record;
  }
  const shown = ({ organization, role, login, expires, createdBy }) => ({ organization, role, login: login ?? null, expires: new Date(expires).toISOString(),
    invitedBy: createdBy.login, destination: { repository: destination.repository, baseBranch: destination.baseBranch } });
  function allow(record, access) {
    if (record.login && record.login.toLowerCase() !== access.identity.login.toLowerCase()) throw refused('This invitation names a different GitHub account.');
  }

  // Guesses are limited for each invitation, and together for codes that name none, so guessing at one blocks no other.
  // An attempt counts before the code is read, so concurrent guesses share one limit. A valid code gives its attempt back.
  async function attempted(code, task) {
    const [, id] = codeIs.exec(typeof code === 'string' ? code.trim() : '') ?? [];
    const key = id && inviteId.test(id) && await stat(filed(id)).then(() => true, () => false) ? id : 'unknown';
    for (const [name, rows] of limited) if (!rows.some(entry => entry.at > now() - ATTEMPTS_FOR)) limited.delete(name);
    const attempts = (limited.get(key) ?? []).filter(entry => entry.at > now() - ATTEMPTS_FOR);
    if (attempts.length >= MAX_ATTEMPTS || !limited.has(key) && limited.size >= MAX_LIMITED) {
      throw refused('Too many invitation attempts on this host. Try again in fifteen minutes.', 429);
    }
    const attempt = { at: now() };
    limited.set(key, [...attempts, attempt]);
    const value = await task();
    limited.set(key, (limited.get(key) ?? []).filter(entry => entry !== attempt));
    return value;
  }

  // Open invitations, after the expired ones are removed.
  async function openInvitations() {
    const names = (await readdir(store).catch(() => [])).filter(name => /\.(json|used)$/.test(name) && inviteId.test(name.replace(/\.(json|used)$/, '')));
    const open = [];
    for (const name of names) {
      let record;
      try { record = JSON.parse(await readFile(join(store, name), 'utf8')); } catch { record = null; }
      if (Number.isSafeInteger(record?.expires) && record.expires <= now()) await unlink(join(store, name)).catch(() => {});
      else if (name.endsWith('.json')) open.push({ id: name.slice(0, -5), record });
    }
    return open;
  }
  async function administrator(request, purpose) {
    const session = await current(request);
    if (await sessionRequired() && session?.role !== 'admin') throw refused('Sign in as an administrator to ' + purpose + '.', session ? 403 : 401);
    return { access: await verified('admin') };
  }
  const needsLaunchCode = record => record.role === 'admin';

  const actions = {
    async state(request) {
      if (!destination) return { status: 'personal' };
      const needed = await sessionRequired();
      const session = await current(request);
      if (needed && !session) return { status: 'signed-out' };
      const access = await verified('enterprise');
      return { status: 'signed-in', entry: session ? 'session' : 'configured-account', role: session?.role ?? null, identity: access.identity,
        canInvite: access.canPropose && (!session || session.role === 'admin'),
        destination: { repository: destination.repository, baseBranch: destination.baseBranch } };
    },
    async invite(request, response, input) {
      const { access } = await administrator(request, 'invite a team member');
      const hours = input?.hours ?? 24;
      if (!text(input?.organization, 100) || !roleIs(input.role) || !Number.isSafeInteger(hours) || hours < 1 || hours > 168 ||
        (input.login !== undefined && !loginIs(input.login))) {
        throw refused('Choose an organization, a role and an expiry between 1 and 168 hours.', 400);
      }
      const id = randomUUID(), secret = randomBytes(32).toString('base64url');
      const open = await openInvitations();
      if (open.length >= MAX_INVITATIONS) throw refused('Too many invitations are open. Remove one before adding another.', 429);
      const record = { id, hash: hashOf(secret).toString('hex'), organization: input.organization.trim(), role: input.role, destination: destinationKey,
        ...(input.login && { login: input.login }), createdBy: access.identity, expires: now() + hours * 60 * 60 * 1000 };
      await mkdir(store, { recursive: true, mode: 0o700 });
      await writeFile(filed(id), JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
      return { status: 'created', invitation: shown(record), code: id + '.' + secret };
    },
    async inspect(request, response, input) {
      const record = await attempted(input?.code, () => readInvitation(input?.code));
      return { status: 'ready', invitation: shown(record), launchCode: needsLaunchCode(record) };
    },
    async invitations(request) {
      await administrator(request, 'see the open invitations');
      return { status: 'ready', invitations: (await openInvitations()).map(({ id, record }) => invitationIs(record) && record.destination === destinationKey
        ? { id, ...shown(record) } : { id, unreadable: true }) };
    },
    async revoke(request, response, input) {
      await administrator(request, 'remove an invitation');
      if (typeof input?.id !== 'string' || !inviteId.test(input.id)) throw refused('Choose an open invitation to remove.', 400);
      try { await unlink(filed(input.id)); } catch { throw refused('This invitation is not open.', 404); }
      return { status: 'removed' };
    },
    async accept(request, response, input) {
      if (input?.confirmed !== true) throw refused('Confirm the organization and role before entering.', 400);
      const record = await attempted(input.code, () => readInvitation(input.code));
      const access = await verified(record.role);
      allow(record, access);
      const enter = async () => {
        // Only one caller can create the spent record, so the invitation is used before anyone enters.
        try {
          await writeFile(spentAt(record.id), JSON.stringify({ ...record, acceptedBy: access.identity, acceptedAt: new Date(now()).toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
        } catch { throw refused('This invitation is not valid. Ask an administrator for a new one.'); }
        await unlink(filed(record.id)).catch(() => {});
        await requireSessions();
        return { status: 'signed-in', role: record.role, organization: record.organization, identity: access.identity, headers: grant(request, response, access, record.role) };
      };
      return needsLaunchCode(record) ? useLaunchCode(input.launchCode, enter) : enter();
    },
    async 'sign-in'(request, response, input) {
      if (!roleIs(input?.role)) throw refused('Choose the team role to open.', 400);
      const access = await verified(input.role);
      return useLaunchCode(input.launchCode, async () => {
        await requireSessions();
        return { status: 'signed-in', role: input.role, identity: access.identity, headers: grant(request, response, access, input.role) };
      });
    },
    async 'sign-out'(request) {
      const session = sessionOf(request);
      if (await sessionRequired() && !session) return { status: 'signed-out' };
      if (session) sessions.delete(session.id);
      await requireSessions();
      return { status: 'signed-out', headers: { 'set-cookie': cookieName(request) + '=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0' } };
    },
  };

  async function handle(request, response, pathname) {
    if (!pathname.startsWith('/api/')) return false;
    const own = pathname.startsWith(PREFIX);
    if (!own && !destination) return false;
    try {
      if (own) {
        const name = pathname.slice(PREFIX.length);
        if (!Object.hasOwn(actions, name)) throw refused('Unknown team entry request.', 404);
        if (!sameOrigin(request)) throw refused('Same-origin Workbench request required.');
        const method = ['state', 'invitations'].includes(name) ? 'GET' : 'POST';
        if (request.method !== method) throw refused('This team entry operation requires ' + method + '.', 405);
        if (method === 'POST' && request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw refused('Submit a JSON request from the Workbench.', 415);
        const { headers, ...value } = await actions[name](request, response, method === 'POST' ? await jsonBody(request, 4096) : undefined);
        sendJson(response, 200, value, headers);
        return true;
      }
      if (!await sessionRequired()) return false;
      // From here every endpoint is closed without a session, whether or not this module knows it.
      const session = await current(request);
      if (!session) {
        if (pathname === CONFIG && request.method === 'GET' && sameOrigin(request)) sendJson(response, 200, { status: 'signed-out', error: closed });
        else sendJson(response, 401, { status: 'signed-out', error: closed, reason: closed });
        return true;
      }
      if (!permitted(pathname, request.method, session.role)) throw refused('Sign in as an administrator for this organization operation.');
      return false;
    } catch (error) {
      const message = error.entryStatus ? error.message : 'Team entry is unavailable on this host.';
      sendJson(response, error.entryStatus ?? 500, { status: 'refused', ...(error.entryCode && { code: error.entryCode }), error: message, reason: message });
      return true;
    }
  }
  return { handle, ready, memberNow, roleOf: request => sessionOf(request)?.role ?? null };
}
