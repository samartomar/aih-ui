import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SERVICE_ENTRY } from './service-client.mjs';

const MAPPING = 'aih-workbench-scan-mapping/1';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^git-sha(?:1-[a-f0-9]{40}|256-[a-f0-9]{64})$/;
const FILE = /^(?:summary\.json|summary\.sigstore|sarif\/[a-f0-9]{64}\.sarif)$/;
const DIGEST = /^[a-f0-9]{64}$/;
const LIMIT = 24 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function startService(consumerDir, request, env = {}) {
  const child = spawn(process.execPath, [SERVICE_ENTRY], { cwd: consumerDir, env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const promise = new Promise(resolveAnswer => {
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', error => resolveAnswer({ ok: false, error: `core service failed: ${error.message}` }));
    child.on('close', status => {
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

/** Only descriptors the Scan host understands reach it; the browser never chooses an output folder. */
export function reviewedRequest(input) {
  const request = {};
  if (text(input?.folder, 4096)) request.folder = input.folder;
  if (input?.source && typeof input.source === 'object') {
    const { type, path, repo, ref, kind, package: name, version, url } = input.source;
    request.source = { type, ...(text(path, 4096) ? { path } : {}), ...(text(repo) ? { repo } : {}), ...(text(ref, 256) ? { ref } : {}),
      ...(text(kind, 32) ? { kind } : {}), ...(text(name, 256) ? { package: name } : {}),
      ...(text(version, 128) ? { version } : {}), ...(text(url) ? { url } : {}) };
  }
  if (Array.isArray(input?.items)) request.items = input.items.slice(0, 64).map(item => ({ path: item?.path, ...(text(item?.label, 256) ? { label: item.label } : {}),
    ...(Array.isArray(item?.executable) ? { executable: item.executable.filter(entry => text(entry, 1024)).slice(0, 64) } : {}) }));
  if (Array.isArray(input?.targets)) request.targets = input.targets.slice(0, 16).map(target => ({ type: target?.type, ...(text(target?.path, 4096) ? { path: target.path } : {}),
    ...(text(target?.repo) ? { repo: target.repo } : {}), ...(text(target?.ref, 256) ? { ref: target.ref } : {}),
    ...(text(target?.package, 256) ? { package: target.package } : {}), ...(text(target?.version, 128) ? { version: target.version } : {}),
    ...(text(target?.url) ? { url: target.url } : {}) }));
  request.kinds = lines(input?.kinds);
  request.tools = lines(input?.tools);
  request.mode = input?.mode === 'ai' ? 'ai' : 'static';
  request.aiConsent = input?.aiConsent === true;
  return request;
}

export function createScanRuns({ consumerDir, stateDirectory, frameworks = [], env = {} }) {
  const root = stateDirectory ? join(stateDirectory, 'scan-output') : undefined;
  const active = new Map();

  async function service(request) {
    return startService(consumerDir, request, env).promise;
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
    const runId = ID.test(input?.runId ?? '') && !active.has(input.runId) ? input.runId : randomUUID();
    const request = reviewedRequest(input);
    await mkdir(root, { recursive: true });
    const outDir = join(root, runId);
    const job = startService(consumerDir, { ...request, op: 'repositoryScan', outDir }, env);
    active.set(runId, { child: job.child, cancelled: false });
    let answer;
    try { answer = await job.promise; } finally { /* cleanup below */ }
    const state = active.get(runId);
    active.delete(runId);
    const exists = await stat(outDir).then(entry => entry.isDirectory(), () => false);
    if (state.cancelled) {
      const kept = exists ? await retained(outDir, false) : { keys: [], results: [], problems: [] };
      const body = { status: 'cancelled', mode: request.mode, origin: undefined, results: kept.results ?? [] };
      const mapping = exists ? await writeMapping(runId, body, request, 'cancelled') : undefined;
      return { ...body, archive: kept.archive,
        reason: `Cancelled. ${kept.keys?.length ?? 0} completed result${kept.keys?.length === 1 ? '' : 's'} kept in the output folder; unfinished targets were not scanned.`,
        output: { runId, directory: outDir, keys: kept.keys ?? [], problems: kept.problems ?? [], mapping, sourcesRecorded: false } };
    }
    if (!answer.ok) return { status: 'refused', reason: 'The Scan host could not assess this source.', results: [], runId };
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
    stop(state.child);
    return true;
  }

  async function runs() {
    if (!root) return [];
    const names = await readdir(root, { withFileTypes: true }).catch(() => []);
    const found = [];
    for (const entry of names.filter(row => row.isDirectory() && ID.test(row.name))) {
      const outDir = join(root, entry.name);
      const mapping = await readFile(join(root, entry.name + '.mapping.json')).then(bytes => ({ bytes, value: JSON.parse(bytes) }), () => null);
      const kept = await retained(outDir, true);
      found.push({ runId: entry.name, directory: outDir, createdAt: mapping?.value?.createdAt, outcome: mapping?.value?.outcome,
        mapping: mapping ? { file: entry.name + '.mapping.json', sha256: sha256(mapping.bytes), bytes: mapping.bytes.length } : undefined,
        keys: kept.keys, problems: kept.problems });
    }
    return found.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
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
    if (!['/api/repository-scan-cancel', '/api/scan-output', '/api/scan-output-file', '/api/scan-advisories', '/api/scan-coverage', '/api/scan-environment'].includes(pathname)) return false;
    const host = request.headers.host;
    if (![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) ||
      request.headers['sec-fetch-site'] === 'cross-site' || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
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
      const provider = process.env.SKILLSPECTOR_PROVIDER;
      reply(response, 200, { status: 'read', ai: { configuredProvider: typeof provider === 'string' && /^[a-z0-9_-]{1,40}$/i.test(provider) ? provider : null },
        output: { durable: Boolean(root) }, frameworks });
    } else if (request.method === 'POST' && ['/api/repository-scan-cancel', '/api/scan-advisories', '/api/scan-coverage'].includes(pathname)) {
      if (request.headers.origin !== `http://${host}` || request.headers['content-type'] !== 'application/json') {
        reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
        return true;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > 4 * 1024 * 1024) { reply(response, 413, { reason: 'Request too large.' }); return true; } chunks.push(chunk); }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks)); } catch { input = null; }
      if (pathname === '/api/repository-scan-cancel') reply(response, 200, { status: ID.test(input?.run ?? '') && cancel(input.run) ? 'cancelling' : 'unknown-run' });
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

  return { run, cancel, runs, handle, root };
}
