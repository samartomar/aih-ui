import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SERVICE_ENTRY, callServiceAsync } from './service-client.mjs';

const MAPPING = 'aih-workbench-scan-mapping/1';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^git-sha(?:1-[a-f0-9]{40}|256-[a-f0-9]{64})$/;
const FILE = /^(?:summary\.json|summary\.sigstore|sarif\/[a-f0-9]{64}\.sarif)$/;
const DIGEST = /^[a-f0-9]{64}$/;
const LIMIT = 24 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// A run of the Scan host that never answers would hold its folder and its slot for good.
const SCAN_HOST_LIMIT_MS = 30 * 60 * 1000;

function startService(consumerDir, request, env = {}, limitMs = SCAN_HOST_LIMIT_MS) {
  const child = spawn(process.execPath, [SERVICE_ENTRY], { cwd: consumerDir, env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const promise = new Promise(resolveAnswer => {
    const out = [], err = [];
    const timer = setTimeout(() => { stop(child); resolveAnswer({ ok: false, timedOut: true, error: 'core service did not answer in time' }); }, limitMs);
    timer.unref?.();
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', error => { clearTimeout(timer); resolveAnswer({ ok: false, error: `core service failed: ${error.message}` }); });
    child.on('close', status => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      try { resolveAnswer({ closed: status, ...JSON.parse(stdout) }); }
      catch { resolveAnswer({ ok: false, closed: status, error: `core service exited ${status}: ${Buffer.concat(err).toString('utf8').trim().slice(0, 500)}` }); }
    });
  });
  child.stdin.end(JSON.stringify(request));
  return { child, promise };
}

function stop(child) {
  if (child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGKILL');
}

const text = (value, limit = 2048) => typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f]/.test(value);
const lines = value => (Array.isArray(value) ? value : []).slice(0, 64).filter(entry => text(entry, 64)).map(String);

const REQUEST_FIELDS = new Set(['folder', 'source', 'items', 'targets', 'kinds', 'tools', 'mode', 'aiConsent', 'runId']);
const TARGET_FIELDS = ['folder', 'source', 'items', 'targets'];
const requestRefusal = reason => Object.assign(new Error(reason), { requestRefusal: true });
const only = (value, allowed, what) => {
  const stray = Object.keys(value).find(key => !allowed.includes(key));
  if (stray !== undefined) throw requestRefusal('Unknown field in ' + what + ': ' + stray.slice(0, 40) + '.');
};
const sourceOf = (value, allowed, what) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw requestRefusal('Choose a ' + what + '.');
  only(value, allowed, what);
  const picked = {};
  for (const key of allowed) if (value[key] !== undefined) {
    if (!text(value[key], key === 'path' ? 4096 : key === 'ref' ? 256 : key === 'version' ? 128 : key === 'kind' ? 32 : 2048)) throw requestRefusal('Choose a valid ' + key + ' for the ' + what + '.');
    picked[key] = value[key];
  }
  return picked;
};

/**
 * The one request the Scan host sees. It names exactly one of folder, source, items or targets (never two, never an empty list)
 * and nothing else: an unknown field refuses the request. The browser never chooses an output folder.
 */
export function reviewedRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw requestRefusal('Choose what to scan.');
  only(input, [...REQUEST_FIELDS], 'the request');
  const present = TARGET_FIELDS.filter(key => input[key] !== undefined && input[key] !== null);
  if (present.length !== 1) throw requestRefusal(present.length ? 'Name exactly one of folder, source, items or targets.' : 'Choose what to scan.');
  const request = {};
  const [field] = present;
  if (field === 'folder') {
    if (!text(input.folder, 4096) || !input.folder) throw requestRefusal('Choose a folder to scan.');
    request.folder = input.folder;
  } else if (field === 'source') request.source = sourceOf(input.source, ['type', 'path', 'repo', 'ref', 'kind', 'package', 'version', 'url'], 'source');
  else {
    const limit = field === 'items' ? 64 : 16;
    if (!Array.isArray(input[field]) || !input[field].length || input[field].length > limit) throw requestRefusal('Name between one and ' + limit + ' ' + field + '.');
    request[field] = input[field].map(entry => {
      if (field === 'targets') return sourceOf(entry, ['type', 'path', 'repo', 'ref', 'package', 'version', 'url'], 'target');
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw requestRefusal('Choose an item folder.');
      const { executable, ...rest } = entry;
      const item = sourceOf(rest, ['path', 'label'], 'item');
      if (!item.path) throw requestRefusal('Choose an item folder.');
      if (executable !== undefined) {
        if (!Array.isArray(executable) || executable.length > 64 || !executable.every(name => text(name, 1024))) throw requestRefusal('Choose valid executable names for the item.');
        item.executable = [...executable];
      }
      return item;
    });
  }
  request.kinds = lines(input.kinds);
  request.tools = lines(input.tools);
  request.mode = input.mode === 'ai' ? 'ai' : 'static';
  request.aiConsent = input.aiConsent === true;
  return request;
}

// The consent a person gave for AI analysis is bound to the targets and provider the host showed them, for this long.
const CONSENT_MS = 10 * 60 * 1000;
const NOT_ENABLED = 'AI analysis is switched off on this host. The operator turns it on with AIH_APPROVED_SCAN_AI=on; until then Scan runs static checks only and nothing is sent to an AI provider.';

export function createScanRuns({ consumerDir, stateDirectory, frameworks = [], env = {}, managed = false, project, limitMs = SCAN_HOST_LIMIT_MS, maxConcurrent = 3,
  aiEnabled = () => process.env.AIH_APPROVED_SCAN_AI === 'on', aiProvider = () => process.env.SKILLSPECTOR_PROVIDER }) {
  const root = stateDirectory ? join(stateDirectory, 'scan-output') : undefined;
  const active = new Map();
  const offers = new Map();
  let advisoryRead; // Where a live advisory check would go, read once per configured value.
  let listing; // The last listing and the folder signature it was read at; dropped whenever a run starts or ends.

  // Through the shared client: it stops a child that does not answer in time and attaches the Catalog inputs this host verified to the operations that read them.
  const service = request => callServiceAsync(consumerDir, request, { env });

  const providerName = () => { const name = aiProvider(); return typeof name === 'string' && /^[a-z0-9_-]{1,40}$/i.test(name) ? name : null; };
  const refuseAi = reason => Object.assign(new Error(reason), { aiRefusal: true });

  /**
   * What an AI run would read, as the host resolves it: the request with every local path replaced by its real path, which a managed host
   * bounds to the configured project. The resolved request is what consent is given to, and what runs.
   */
  async function aiPlan(request) {
    const local = async path => {
      if (typeof path !== 'string') throw refuseAi('A local target could not be opened.');
      const resolved = await realpath(path).catch(() => { throw refuseAi('A local target could not be opened.'); });
      if (managed) {
        const base = project && await realpath(project).catch(() => null);
        const name = base && relative(base, resolved);
        if (!base || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) throw refuseAi('On a managed host AI analysis may read only the configured project folder.');
      }
      return resolved;
    };
    const isLocal = type => type === 'folder' || type === 'npm-file';
    const check = target => { if (!isLocal(target.type) && !['git', 'npm', 'remote'].includes(target.type)) throw refuseAi('Choose a supported Scan source.'); return target; };
    const resolved = { mode: request.mode, kinds: request.kinds, tools: request.tools };
    if (request.folder !== undefined) resolved.folder = await local(request.folder);
    if (request.source) resolved.source = isLocal(check(request.source).type) ? { ...request.source, path: await local(request.source.path) } : request.source;
    if (request.items) resolved.items = await Promise.all(request.items.map(async item => ({ ...item, path: await local(item.path) })));
    if (request.targets) resolved.targets = await Promise.all(request.targets.map(async target => isLocal(check(target).type) ? { ...target, path: await local(target.path) } : target));
    const shown = target => ({ type: target.type, ...Object.fromEntries(['path', 'repo', 'ref', 'kind', 'package', 'version', 'url'].filter(key => target[key]).map(key => [key, target[key]])) });
    const targets = resolved.folder !== undefined ? [{ type: 'folder', path: resolved.folder }] : resolved.source ? [shown(resolved.source)]
      : resolved.items ? resolved.items.map(item => ({ type: 'folder', path: item.path, ...(item.label ? { label: item.label } : {}), ...(item.executable?.length ? { executable: item.executable } : {}) }))
        : resolved.targets.map(shown);
    return { resolved, targets, digest: sha256(Buffer.from(JSON.stringify({ provider: providerName(), resolved }))) };
  }

  /** The host's own statement of what AI analysis would read and where it would go. Consent is given to this, not to a checkbox. */
  async function consentOffer(input) {
    if (!aiEnabled()) return { status: 'refused', reason: NOT_ENABLED };
    let plan;
    try { plan = await aiPlan(reviewedRequest({ ...input, mode: 'ai' })); }
    catch (error) { if (error.aiRefusal || error.requestRefusal) return { status: 'refused', reason: error.message }; throw error; }
    for (const [token, offer] of offers) if (offer.expires < Date.now()) offers.delete(token);
    if (offers.size >= 64) return { status: 'refused', reason: 'Too many open AI consent offers. Try again shortly.' };
    const token = randomUUID();
    offers.set(token, { digest: plan.digest, resolved: plan.resolved, expires: Date.now() + CONSENT_MS });
    return { status: 'ready', token, expiresInSeconds: CONSENT_MS / 1000, provider: providerName(),
      providerNote: providerName() ? 'Scanned content is sent to the ' + providerName() + ' provider configured for SkillSpector.'
        : 'No AI provider is configured for SkillSpector, so AI mode runs static checks only and nothing is sent.', targets: plan.targets };
  }

  /**
   * AI mode runs only when the operator switched it on and the consent token names exactly this request and this provider. Each token is used once.
   * What runs is the resolved request recorded in the offer, never a second reading of the request's targets.
   */
  async function aiPermission(input, request) {
    if (!aiEnabled()) return { ok: false, reason: NOT_ENABLED };
    const offer = typeof input?.aiConsent === 'string' ? offers.get(input.aiConsent) : undefined;
    if (!offer || offer.expires < Date.now()) return { ok: false, reason: 'Review the targets and provider for AI analysis, and confirm them, before the run.' };
    offers.delete(input.aiConsent);
    let plan;
    try { plan = await aiPlan(request); } catch (error) { if (error.aiRefusal) return { ok: false, reason: error.message }; throw error; }
    return plan.digest === offer.digest ? { ok: true, request: { ...offer.resolved, aiConsent: true } }
      : { ok: false, reason: 'The targets or provider changed after you confirmed them. Review them again.' };
  }

  async function retained(outDir, brief) {
    const answer = await service({ op: 'scanRetained', outDir, brief });
    return answer.ok ? answer : { status: 'unavailable', keys: [], problems: [{ reason: answer.error }], results: [] };
  }

  async function writeMapping(runId, body, request, outcome) {
    const mapping = {
      format: MAPPING, runId, createdAt: new Date().toISOString(), outcome, mode: body.mode ?? request.mode, origin: body.origin,
      requested: request.targets ? { targets: request.targets.map(target => ({ type: target.type })) }
        : request.items ? { items: request.items.map(item => ({ label: item.label })) } : { source: request.source?.type ?? 'folder' },
      note: 'Unsigned. It names the source each result came from; it is not part of any Scan summary or signature.',
      results: (body.results ?? []).map(row => ({ name: row.name, kind: row.kind, status: row.status, ...(row.scanKey ? { scanKey: row.scanKey } : {}),
        ...(row.reason ? { reason: row.reason, code: row.code } : {}), ...(row.source ? { source: row.source } : {}), ...(row.target ? { target: row.target } : {}) })),
    };
    const file = join(root, runId + '.mapping.json');
    const bytes = Buffer.from(JSON.stringify(mapping, null, 2) + '\n');
    await writeFile(file + '.tmp', bytes);
    await rename(file + '.tmp', file);
    return { file: runId + '.mapping.json', sha256: sha256(bytes), bytes: bytes.length };
  }

  async function run(input) {
    if (!root) return { status: 'unavailable', reason: 'This Workbench host keeps no durable Scan output.', results: [] };
    let request;
    try { request = reviewedRequest(input); } catch (error) { if (error.requestRefusal) return { status: 'refused', reason: error.message, results: [] }; throw error; }
    // Scans are bounded: each starts a child that reads a whole source.
    if (active.size >= maxConcurrent) return { status: 'refused', reason: 'This host is already running ' + active.size + ' scans. Wait for one to finish.', results: [] };
    // The id is claimed in the same step that checks it: an await between the two let two requests share one folder.
    const runId = ID.test(input?.runId ?? '') && !active.has(input.runId) ? input.runId : randomUUID();
    const state = { child: null, cancelled: false };
    active.set(runId, state);
    request.aiConsent = false;
    let answer;
    const outDir = join(root, runId);
    try {
      if (request.mode === 'ai') {
        const permission = await aiPermission(input, request);
        if (!permission.ok) return { status: 'refused', reason: permission.reason, results: [], runId };
        request = permission.request;
      }
      await mkdir(root, { recursive: true });
      if (!state.cancelled) {
        const job = startService(consumerDir, { ...request, op: 'repositoryScan', outDir }, env, limitMs);
        state.child = job.child;
        if (state.cancelled) stop(job.child);
        answer = await job.promise;
      } else answer = { ok: false };
    } finally { active.delete(runId); listing = undefined; }
    const exists = await stat(outDir).then(entry => entry.isDirectory(), () => false);
    if (state.cancelled) {
      const kept = exists ? await retained(outDir, false) : { keys: [], results: [], problems: [] };
      const body = { status: 'cancelled', mode: request.mode, origin: undefined, results: kept.results ?? [] };
      const mapping = exists ? await writeMapping(runId, body, request, 'cancelled') : undefined;
      return { ...body, archive: kept.archive,
        reason: `Cancelled. ${kept.keys?.length ?? 0} completed result${kept.keys?.length === 1 ? '' : 's'} kept in the output folder; unfinished targets were not scanned.`,
        output: { runId, directory: outDir, keys: kept.keys ?? [], problems: kept.problems ?? [], mapping, sourcesRecorded: false } };
    }
    if (!answer.ok) return { status: 'refused', reason: answer.timedOut ? 'Scan did not finish in time and was stopped.' : 'The Scan host could not assess this source.', results: [], runId };
    const { ok, closed, ...body } = answer;
    if (!exists) return { ...body, runId };
    const kept = await retained(outDir, true);
    const mapping = await writeMapping(runId, body, request, body.status);
    return { ...body, output: { runId, directory: outDir, keys: kept.keys ?? [], problems: kept.problems ?? [], mapping, sourcesRecorded: true } };
  }

  function cancel(runId) {
    const state = active.get(runId);
    if (!state) return false;
    state.cancelled = true;
    if (state.child) stop(state.child);
    return true;
  }

  async function runs() {
    if (!root) return [];
    const names = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(row => row.isDirectory() && ID.test(row.name));
    // One signature of what the folder holds: an unchanged folder is answered from the last listing without starting a process.
    const signature = (await Promise.all(names.map(async row => row.name + ':' + await stat(join(root, row.name)).then(entry => entry.mtimeMs, () => 0) + ':' +
      await stat(join(root, row.name + '.mapping.json')).then(entry => entry.mtimeMs, () => 0)))).join('|');
    if (listing?.signature === signature) return listing.value;
    const outDirs = names.map(row => join(root, row.name));
    const answer = outDirs.length ? await service({ op: 'scanRetainedMany', outDirs, brief: true }) : { ok: true, runs: [] };
    const kept = new Map((answer.ok ? answer.runs : []).map(row => [row.outDir, row]));
    const found = [];
    for (const entry of names) {
      const outDir = join(root, entry.name);
      const mapping = await readFile(join(root, entry.name + '.mapping.json')).then(bytes => ({ bytes, value: JSON.parse(bytes) }), () => null);
      const read = kept.get(outDir) ?? { keys: [], problems: [{ reason: answer.error ?? 'unreadable' }] };
      found.push({ runId: entry.name, directory: outDir, createdAt: mapping?.value?.createdAt, outcome: mapping?.value?.outcome,
        mapping: mapping ? { file: entry.name + '.mapping.json', sha256: sha256(mapping.bytes), bytes: mapping.bytes.length } : undefined,
        keys: read.keys, problems: read.problems });
    }
    const value = found.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (answer.ok) listing = { signature, value };
    return value;
  }

  async function readFileFor({ run: runId, key, file, sha256: expected, mapping }) {
    if (!root || !ID.test(runId ?? '')) throw Object.assign(new Error('Choose a retained run.'), { code: 'invalid' });
    if (mapping) {
      const bytes = await readFile(join(root, runId + '.mapping.json'));
      if (sha256(bytes) !== expected) throw Object.assign(new Error('The retained mapping changed.'), { code: 'changed' });
      return bytes;
    }
    if (!KEY.test(key ?? '') || !FILE.test(file ?? '') || !DIGEST.test(expected ?? '')) throw Object.assign(new Error('Choose an exact retained file.'), { code: 'invalid' });
    const rootReal = await realpath(root);
    const target = await realpath(join(root, runId, key, file));
    const name = relative(rootReal, target);
    if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) throw Object.assign(new Error('Outside the retained output.'), { code: 'invalid' });
    const size = (await stat(target)).size;
    if (size > LIMIT) throw Object.assign(new Error('Too large.'), { code: 'invalid' });
    const bytes = await readFile(target);
    if (sha256(bytes) !== expected) throw Object.assign(new Error('The retained file changed after it was listed.'), { code: 'changed' });
    return bytes;
  }

  async function retainedKeys() {
    const all = await runs();
    return [...new Set(all.flatMap(entry => entry.keys.map(row => row.key)))];
  }

  const reply = (response, status, value) => response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value));

  async function handle(request, response, pathname) {
    if (!['/api/repository-scan-cancel', '/api/scan-output', '/api/scan-output-file', '/api/scan-advisories', '/api/scan-coverage', '/api/scan-environment', '/api/scan-ai-consent'].includes(pathname)) return false;
    const host = request.headers.host;
    if (![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
      reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
      return true;
    }
    if (pathname === '/api/scan-output' && request.method === 'GET') {
      reply(response, 200, { status: root ? 'read' : 'unavailable', runs: await runs() });
    } else if (pathname === '/api/scan-output-file' && request.method === 'GET') {
      const params = new URL(request.url, `http://${host}`).searchParams;
      try {
        const bytes = await readFileFor({ run: params.get('run'), key: params.get('key'), file: params.get('file'),
          sha256: params.get('sha256'), mapping: params.get('mapping') === '1' });
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store',
          'content-disposition': 'attachment', 'x-content-type-options': 'nosniff' }).end(bytes);
      } catch (error) {
        reply(response, error.code === 'changed' ? 409 : 404, { status: 'failed', reason: error.code ? error.message : 'The retained file is unavailable.' });
      }
    } else if (pathname === '/api/scan-environment' && request.method === 'GET') {
      const configured = process.env.AIH_APPROVED_ADVISORY_ENDPOINT ?? '';
      if (advisoryRead?.configured !== configured) advisoryRead = { configured, answer: await service({ op: 'scanAdvisoryEndpoint' }) };
      const advisory = advisoryRead.answer;
      reply(response, 200, { status: 'read', ai: { enabled: aiEnabled(), configuredProvider: providerName() },
        advisory: advisory.ok ? { status: advisory.status, custom: advisory.custom, origin: advisory.origin, reason: advisory.reason } : { status: 'unavailable' },
        output: { durable: Boolean(root) }, frameworks });
    } else if (request.method === 'POST' && ['/api/repository-scan-cancel', '/api/scan-advisories', '/api/scan-coverage', '/api/scan-ai-consent'].includes(pathname)) {
      if (request.headers.origin !== `http://${host}` || request.headers['content-type'] !== 'application/json') {
        reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
        return true;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > 4 * 1024 * 1024) { reply(response, 413, { reason: 'Request too large.' }); return true; } chunks.push(chunk); }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks)); } catch { input = null; }
      if (pathname === '/api/scan-ai-consent') reply(response, 200, input && typeof input === 'object' ? await consentOffer(input) : { status: 'refused', reason: 'Choose what to scan.' });
      else if (pathname === '/api/repository-scan-cancel') reply(response, 200, { status: ID.test(input?.run ?? '') && cancel(input.run) ? 'cancelling' : 'unknown-run' });
      else if (pathname === '/api/scan-advisories') {
        if (!root || !ID.test(input?.run ?? '') || !KEY.test(input?.key ?? '')) reply(response, 400, { status: 'invalid', reason: 'Choose a retained assessment.' });
        else {
          const answer = await service({ op: 'scanAdvisories', outDir: join(root, input.run), key: input.key,
            includePrivate: input.includePrivate === true, confirmed: input.confirmed === true });
          reply(response, answer.ok ? 200 : 422, answer.ok ? answer : { status: 'failed', reason: 'The advisory check could not run.' });
        }
      } else {
        const answer = await service({ op: 'scanCoverage', framework: input?.framework, scannedKeys: input?.scannedKeys,
          retained: input?.retained === true ? await retainedKeys() : undefined, saved: input?.saved === true });
        reply(response, answer.ok ? 200 : 422, answer.ok ? answer : { status: 'failed', reason: 'Coverage could not be checked.' });
      }
    } else reply(response, 405, { status: 'invalid', reason: 'Unsupported request.' });
    return true;
  }

  return { run, cancel, runs, handle, root, consentOffer };
}
