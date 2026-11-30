import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SERVICE_ENTRY } from './service-client.mjs';

function call(consumerDir, request, env = {}) {
  return new Promise(resolveAnswer => {
    const child = spawn(process.execPath, [SERVICE_ENTRY], { cwd: consumerDir, env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.on('error', error => resolveAnswer({ ok: false, error: error.message }));
    child.on('close', () => { try { resolveAnswer(JSON.parse(Buffer.concat(out))); } catch { resolveAnswer({ ok: false, error: 'unreadable service answer' }); } });
    child.stdin.end(JSON.stringify(request));
  });
}

/** Ties a queued source to the Scan results that cover exactly its material, optionally scanning a project folder first. */
export function createSourceAssociation({ consumerDir, scanRuns, project, env = {} }) {
  const reply = (response, status, value) => response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value));
  async function projectFolder(path) {
    if (!project || typeof path !== 'string' || path.startsWith('/') || /[\:\0]/.test(path) || path.split('/').includes('..')) return null;
    const root = await realpath(project).catch(() => null);
    const folder = root && await realpath(join(root, path)).catch(() => null);
    const name = folder && relative(root, folder);
    return name !== null && name !== undefined && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name) ? folder : null;
  }
  async function handle(request, response, pathname) {
    if (pathname !== '/api/source-association') return false;
    const host = request.headers.host;
    if (request.method !== 'POST' || request.headers.origin !== `http://${host}` || ![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) ||
      request.headers['content-type'] !== 'application/json' || request.headers['sec-fetch-site'] === 'cross-site') {
      reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
      return true;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 2 * 1024 * 1024) { reply(response, 413, { reason: 'Request too large.' }); return true; } chunks.push(chunk); }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks)); } catch { reply(response, 400, { reason: 'Expected a JSON request.' }); return true; }
    let scanned;
    if (input?.scanLocal) {
      const folder = await projectFolder(input.scanLocal);
      if (!folder) { reply(response, 200, { status: 'refused', reason: 'Choose a source folder inside the configured project.' }); return true; }
      const run = await scanRuns.run({ folder, mode: 'static' });
      scanned = { runId: run.output?.runId, status: run.status, items: run.results?.length ?? 0 };
    }
    const runs = await scanRuns.runs();
    const answer = await call(consumerDir, { op: 'sourceAssociation', files: input?.files, outDirs: runs.map(run => run.directory),
      reference: typeof input?.reference === 'string' ? input.reference.slice(0, 600) : undefined }, env);
    reply(response, answer.ok ? 200 : 422, answer.ok ? { ...answer, ...(scanned ? { scanned } : {}) } : { status: 'failed', reason: 'The Scan association could not be checked.' });
    return true;
  }
  return { handle };
}
