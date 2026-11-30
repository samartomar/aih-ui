import { callServiceAsync } from './service-client.mjs';
import { readFile } from 'node:fs/promises';

export function createApprovedSetup(consumerDir, { project, env } = {}) {
  return async (request, response, pathname) => {
    if (pathname !== '/api/approved-setup') return false;
    const reply = (status, value) => response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }).end(JSON.stringify(value));
    const host = request.headers.host;
    if (![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) ||
        request.headers.origin !== `http://${host}` || request.headers['sec-fetch-site'] === 'cross-site') {
      reply(403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
      return true;
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
      reply(405, { status: 'refused', reason: 'Submit a JSON request from the Workbench.' });
      return true;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reply(413, { status: 'refused', reason: 'This setup request is too large.' });
        return true;
      }
      chunks.push(chunk);
    }
    let input;
    try {
      input = JSON.parse(Buffer.concat(chunks));
    } catch {
      reply(400, { status: 'refused', reason: 'Expected a JSON setup request.' });
      return true;
    }
    if (input?.action === 'profile-example') {
      if (!['analyst', 'developer'].includes(input.example)) {
        reply(400, { status: 'refused', reason: 'Choose an available Profile example.' });
        return true;
      }
      const origin = new URL(`../workbench/profiles/${input.example}.json`, import.meta.url);
      input = { action: 'profile-example', bundle: JSON.parse(await readFile(origin, 'utf8')) };
    }
    const result = await callServiceAsync(consumerDir, { ...input, hostProject: project, op: 'approvedSetup' }, { env: env?.() });
    reply(result.ok ? 200 : 503, result.ok ? result : { status: 'unavailable', reason: 'The installed package could not read this setup input.' });
    return true;
  };
}
