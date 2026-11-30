import { readFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

const commitIs = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

export function sameOrigin(request) {
  const { host, origin } = request.headers;
  return [`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) &&
    request.headers['sec-fetch-site'] !== 'cross-site' && (!origin || origin === `http://${host}`) &&
    (request.method !== 'POST' || origin === `http://${host}`);
}

export async function jsonBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { return undefined; }
}

export const sendJson = (response, status, value, headers = {}) => response.writeHead(status, {
  'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers,
}).end(JSON.stringify(value));

// The host chooses every input directory at startup. A request only names one of their commits.
export function configuredSets(env = process.env) {
  const paths = env.AIH_APPROVED_CATALOG_SETS?.split(delimiter).filter(Boolean) ?? [];
  if (paths.length > 8 || paths.some(path => !isAbsolute(path))) throw Error('Configure up to eight absolute Catalog input directories.');
  return paths;
}

async function pinOf(directory) {
  try {
    const { data } = JSON.parse(await readFile(join(directory, 'public', 'catalog.json'), 'utf8'));
    return commitIs(data?.commit) && typeof data.repository === 'string' ? { repository: data.repository, commit: data.commit } : null;
  } catch { return null; }
}

/**
 * Opens one supported Catalog revision at a time. `build` makes the complete adapter for a set, so frameworks,
 * evidence, plans and policy checks all read the same inputs. A review prepared on another set cannot be applied.
 */
export async function createCatalogSets({ build, directories = configuredSets(), service, packages = [], verify, authority }) {
  const initial = await build();
  // Building an adapter changes nothing on this host. Policy handlers follow only the set that is open.
  initial?.activate?.();
  const sets = new Map();
  const defaultPin = initial?.identities?.published.catalogPin ?? null;
  const first = { commit: defaultPin?.commit ?? null, pin: defaultPin, adapter: initial, env: initial?.env ?? {} };
  const label = defaultPin?.commit ?? initial?.identities?.verification?.declared?.commit;
  sets.set(first.commit, first);
  const refused = [];
  for (const directory of directories) {
    const pin = await pinOf(directory);
    if (!pin) { refused.push({ commit: null, reason: 'A further prepared Catalog folder could not be read.' }); continue; }
    if (pin.commit === label || sets.has(pin.commit)) {
      refused.push({ commit: pin.commit, reason: 'A second prepared folder names a commit this host already holds. It was not opened.' });
      continue;
    }
    const verification = await verify(directory);
    if (verification.status !== 'verified' || verification.checked.commit !== pin.commit) {
      refused.push({ commit: pin.commit, reason: verification.reason ?? 'The prepared Catalog data was not checked against its Git commit.' });
      continue;
    }
    sets.set(pin.commit, { commit: pin.commit, pin, directory, verification,
      env: { AIH_APPROVED_CATALOG_INPUTS: directory, AIH_APPROVED_TOOL_CONSUMER: directory, AIH_APPROVED_CATALOG_CONTENT: undefined } });
  }
  let active = first, changing = Promise.resolve();

  // Two requests for one set share one build.
  const adapterOf = set => set.opening ??= openAdapter(set).catch(error => { set.opening = undefined; throw error; });
  async function openAdapter(set) {
    if (set.adapter) return set.adapter;
    const adapter = await build({ directory: set.directory, env: set.env, verification: set.verification });
    const { published } = adapter.identities;
    if (published.catalogPin?.commit !== set.commit) {
      adapter.close();
      throw Error(published.problems?.[0] ?? 'The prepared Catalog data could not be opened.');
    }
    set.env = adapter.env ?? set.env;
    return (set.adapter = adapter);
  }

  function select(set) {
    const run = changing.then(async () => {
      const adapter = await adapterOf(set);
      const previous = active;
      active = set;
      adapter.activate?.();
      if (previous !== set) previous.adapter.close();
    });
    changing = run.catch(() => {});
    return run;
  }

  const listing = () => [...sets.values()].map(set => ({ commit: set.commit, repository: set.pin?.repository ?? null,
    active: set === active, default: set === first, verified: Boolean(set.pin),
    ...(set.pin && { checked: (set.verification ?? set.adapter?.identities?.verification)?.checked ?? null }) }));

  // On an organization's host a member may open only the verified set the published policy names.
  async function policySet() {
    const pins = await authority.policyPins();
    return [...sets.values()].find(set => set.pin && pins.some(pin => pin.repository === set.pin.repository && pin.commit === set.pin.commit)) ?? null;
  }

  async function compare(target, ids) {
    const before = active, adapter = await adapterOf(target);
    const from = before.adapter.identities.published, to = adapter.identities.published;
    const names = value => new Map(value.frameworks.map(row => [row.sha256, row.frameworkId]));
    const oldNames = names(from), newNames = names(to);
    const key = (map, item) => map.get(item.framework) + '/' + item.itemId;
    const found = new Map(to.items.map(item => [key(newNames, item), item]));
    const current = new Map(from.items.map(item => [item.id, item]));
    const chosen = ids.map(id => current.get(id));
    const next = chosen.map(item => item && found.get(key(oldNames, item)));
    const read = async (set, items) => {
      const rows = items.filter(Boolean).map(({ id, scanKey }) => ({ id, scanKey }));
      if (!rows.length) return new Map();
      const result = await service({ op: 'policyEvidence', items: rows }, set.env);
      return new Map((result.evidence ?? []).map(row => [row.item, row]));
    };
    const [was, will] = await Promise.all([read(before, chosen), read(target, next)]);
    const evidenceOf = row => row && { status: row.status, scanKey: row.scanKey, revision: row.revision ?? null, summarySha256: row.summarySha256 ?? null, release: row.release ?? null };
    const items = ids.map((id, index) => {
      const item = chosen[index], other = next[index];
      const left = evidenceOf(was.get(id)) ?? null, right = other ? evidenceOf(will.get(other.id)) ?? null : null;
      return { from: id, itemId: item?.itemId ?? null, title: item?.title ?? null, to: other?.id ?? null,
        status: !item ? 'unknown' : !other ? 'removed' : other.contentSha256 === item.contentSha256 ? 'unchanged' : 'changed',
        evidence: { before: left, after: right, same: Boolean(left && right && left.scanKey === right.scanKey && left.summarySha256 === right.summarySha256) } };
    });
    const frameworkIds = new Map(to.frameworks.map(row => [row.frameworkId, row.sha256]));
    const total = new Set([...from.items.map(item => key(oldNames, item)), ...found.keys()]);
    return { status: 'ready', from: before.pin, to: target.pin, items,
      frameworkIds: from.frameworks.flatMap(row => frameworkIds.has(row.frameworkId) ? [[row.sha256, frameworkIds.get(row.frameworkId)]] : []),
      frameworks: { before: from.frameworks.length, after: to.frameworks.length,
        added: to.frameworks.filter(row => !from.frameworks.some(old => old.frameworkId === row.frameworkId)).map(row => row.name),
        removed: from.frameworks.filter(row => !to.frameworks.some(old => old.frameworkId === row.frameworkId)).map(row => row.name) },
      catalog: { items: total.size, before: from.items.length, after: to.items.length }, versions: Object.fromEntries(packages.map(row => [row.name, row.version])) };
  }

  let identities = new Map();
  async function describe(op, set, request = {}) {
    const result = await service({ ...request, op }, set.env);
    return result.ok ? result : { status: 'unavailable', reason: 'The installed packages could not describe these inputs.' };
  }

  async function handle(request, response, pathname) {
    if (!['/api/catalog-sets', '/api/catalog-sets/select', '/api/catalog-sets/compare', '/api/input-identities', '/api/contract-matrix'].includes(pathname)) return false;
    const reply = (status, value) => { sendJson(response, status, value); return true; };
    if (!sameOrigin(request)) return reply(403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
    const post = pathname.endsWith('/select') || pathname.endsWith('/compare');
    if (request.method !== (post ? 'POST' : 'GET') || post && request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      return reply(405, { status: 'refused', reason: 'Submit a JSON request from the Workbench.' });
    }
    if (!active.adapter.identities) return reply(409, { status: 'unavailable', reason: 'This host has no prepared Catalog inputs.' });
    if (pathname === '/api/catalog-sets') {
      let policy;
      if (authority?.managed) policy = await policySet().then(set => set ? { status: 'held', commit: set.commit, active: set === active } : { status: 'not-held' }, () => ({ status: 'unavailable' }));
      return reply(200, { status: 'ready', sets: listing(), refused, ...(policy && { policy }) });
    }
    if (pathname === '/api/contract-matrix') {
      return reply(200, { status: 'ready', ...await describe('contractMatrix', active, { versions: Object.fromEntries(packages.map(row => [row.name, row.version])) }) });
    }
    if (pathname === '/api/input-identities') {
      const set = active;
      if (!identities.has(set.commit)) identities.set(set.commit, await describe('inputIdentities', set));
      return reply(200, { status: 'ready', packages: packages.map(({ name, version, sha256, commit }) => ({ name, version, sha256, commit })),
        verification: set.adapter?.identities?.verification, ...identities.get(set.commit) });
    }
    const input = await jsonBody(request, 64 * 1024);
    const set = sets.get(input?.commit);
    if (!set || !commitIs(set.commit)) return reply(404, { status: 'unavailable', reason: 'This host has no prepared Catalog data for that commit.' });
    try {
      if (pathname.endsWith('/select')) {
        if (authority?.managed && await authority.role(request) !== 'admin' && await policySet().catch(() => null) !== set) {
          return reply(403, { status: 'refused', reason: 'You can open only the Catalog data the published organization policy names. Ask an administrator to open other data.' });
        }
        await select(set);
        return reply(200, { status: 'ready', active: set.pin, sets: listing() });
      }
      const ids = input.items ?? [];
      if (!Array.isArray(ids) || ids.length > 256 || ids.some(id => typeof id !== 'string' || id.length > 600) || new Set(ids).size !== ids.length) {
        return reply(400, { status: 'invalid', reason: 'Choose up to 256 exact Catalog items to compare.' });
      }
      return reply(200, await compare(set, ids));
    } catch { return reply(409, { status: 'unavailable', reason: 'The prepared Catalog data for that commit could not be opened.' }); }
  }

  return { handle, current: () => active.adapter, env: () => active.env, close: () => { for (const set of sets.values()) set.adapter?.close(); } };
}
