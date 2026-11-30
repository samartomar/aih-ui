import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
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
const ATTEMPTS_FOR = 15 * 60 * 1000;
const MAX_INVITATIONS = 100;
const closed = 'Sign in to open this organization workspace.';
const hashOf = value => createHash('sha256').update(value).digest();
const roleIs = value => value === 'admin' || value === 'enterprise';
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\0-\x1f]/.test(value);
const refused = (message, status = 403) => Object.assign(Error(message), { entryStatus: status });

/**
 * Entry to one configured organization. Every session is granted by the GitHub identity this host verifies: an
 * invitation names the organization and role a person was asked to use and never adds access. Secrets are random,
 * reach the browser once, and only their SHA-256 is kept here.
 */
export function createTeamEntry({ enterpriseGithub, directory, sharedInvitations,
  invitations = process.env.AIH_WORKBENCH_INVITATIONS, now = Date.now }) {
  const store = invitations || sharedInvitations || join(directory, 'invitations');
  if (!isAbsolute(store)) throw Error('AIH_WORKBENCH_INVITATIONS must be an absolute directory.');
  const statePath = join(directory, 'state.json');
  const sessions = new Map();
  const destination = enterpriseGithub?.destination;
  const destinationKey = destination && JSON.stringify([destination.repository.toLowerCase(), destination.baseBranch, destination.policyPath]);
  let required, attempts = [];

  // A host opens with its configured GitHub account until someone signs out. From then on every page needs a session.
  async function sessionRequired() {
    if (required === undefined) {
      try { required = JSON.parse(await readFile(statePath, 'utf8')).sessionRequired === true; }
      catch (error) { required = error.code !== 'ENOENT'; }
    }
    return required;
  }
  async function requireSessions() {
    required = true;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(statePath, JSON.stringify({ sessionRequired: true }) + '\n', { mode: 0o600 });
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

  const filed = id => join(store, id + '.json');
  const spentAt = id => join(store, id + '.used');
  async function readInvitation(code) {
    const [, id, secret] = codeIs.exec(typeof code === 'string' ? code.trim() : '') ?? [];
    const failed = refused('This invitation is not valid. Ask an administrator for a new one.');
    if (!id || !inviteId.test(id)) throw failed;
    let record;
    if (await stat(spentAt(id)).then(() => true, error => error.code !== 'ENOENT')) throw failed;
    try { record = JSON.parse(await readFile(filed(id), 'utf8')); } catch { throw failed; }
    const expected = Buffer.from(typeof record.hash === 'string' ? record.hash : '', 'hex');
    if (record.id !== id || expected.length !== 32 || !timingSafeEqual(expected, hashOf(secret)) || !roleIs(record.role)) throw failed;
    if (!(record.expires > now())) throw refused('This invitation expired. Ask an administrator for a new one.');
    if (record.destination !== destinationKey) throw refused('This invitation belongs to a different organization repository. Open the Workbench configured for it.');
    return record;
  }
  const shown = ({ organization, role, login, expires, createdBy }) => ({ organization, role, login: login ?? null, expires: new Date(expires).toISOString(),
    invitedBy: createdBy.login, destination: { repository: destination.repository, baseBranch: destination.baseBranch } });
  function allow(record, access) {
    if (record.login && record.login.toLowerCase() !== access.identity.login.toLowerCase()) throw refused('This invitation names a different GitHub account.');
  }

  // An attempt counts before the code is read, so concurrent guesses share one limit. A valid code gives its attempt back.
  async function attempted(task) {
    attempts = attempts.filter(entry => entry.at > now() - ATTEMPTS_FOR);
    if (attempts.length >= MAX_ATTEMPTS) throw refused('Too many invitation attempts on this host. Try again in fifteen minutes.', 429);
    const attempt = { at: now() };
    attempts.push(attempt);
    const value = await task();
    attempts = attempts.filter(entry => entry !== attempt);
    return value;
  }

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
      const session = await current(request);
      if (await sessionRequired() && session?.role !== 'admin') throw refused('Sign in as an administrator to invite a team member.', session ? 403 : 401);
      const access = await verified('admin');
      const hours = input?.hours ?? 24;
      if (!text(input?.organization, 100) || !roleIs(input.role) || !Number.isSafeInteger(hours) || hours < 1 || hours > 168 ||
        (input.login !== undefined && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(input.login))) {
        throw refused('Choose an organization, a role and an expiry between 1 and 168 hours.', 400);
      }
      const id = randomUUID(), secret = randomBytes(32).toString('base64url');
      const open = await readdir(store).catch(() => []);
      if (open.filter(name => name.endsWith('.json')).length >= MAX_INVITATIONS) throw refused('Too many invitations are open. Remove expired invitations before adding another.', 429);
      const record = { id, hash: hashOf(secret).toString('hex'), organization: input.organization.trim(), role: input.role, destination: destinationKey,
        ...(input.login && { login: input.login }), createdBy: access.identity, expires: now() + hours * 60 * 60 * 1000 };
      await mkdir(store, { recursive: true, mode: 0o700 });
      await writeFile(filed(id), JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
      return { status: 'created', invitation: shown(record), code: id + '.' + secret };
    },
    async inspect(request, response, input) { return { status: 'ready', invitation: shown(await attempted(() => readInvitation(input?.code))) }; },
    async accept(request, response, input) {
      if (input?.confirmed !== true) throw refused('Confirm the organization and role before entering.', 400);
      const record = await attempted(() => readInvitation(input.code));
      const access = await verified(record.role);
      allow(record, access);
      // Only one caller can create the spent record, so the invitation is used before anyone enters.
      try {
        await writeFile(spentAt(record.id), JSON.stringify({ ...record, acceptedBy: access.identity, acceptedAt: new Date(now()).toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
      } catch { throw refused('This invitation is not valid. Ask an administrator for a new one.'); }
      await unlink(filed(record.id)).catch(() => {});
      await requireSessions();
      return { status: 'signed-in', role: record.role, organization: record.organization, identity: access.identity, headers: grant(request, response, access, record.role) };
    },
    async 'sign-in'(request, response, input) {
      if (!roleIs(input?.role)) throw refused('Choose the team role to open.', 400);
      const access = await verified(input.role);
      await requireSessions();
      return { status: 'signed-in', role: input.role, identity: access.identity, headers: grant(request, response, access, input.role) };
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
        const method = name === 'state' ? 'GET' : 'POST';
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
      sendJson(response, error.entryStatus ?? 500, { status: 'refused', error: message, reason: message });
      return true;
    }
  }
  return { handle };
}
