// One same-origin JSON endpoint for the installed-state panels: authored changes (personal hosts only) and maintenance
// decisions (both hosts). A host that takes its project's authority from an organization policy refuses authored changes.
// Beside it is the administrator's own review of what is installed in the host's folder, which applies nothing.
import { createInstalledChanges } from './installed-changes.mjs';
import { createInstalledMaintenance, createInstalledStore } from './installed-maintenance.mjs';
import { createRemovalReview } from './removal-review.mjs';

export const INSTALLED_ROUTE = '/api/approved-installed';
export const REMOVAL_ROUTE = '/api/approved-removal-review';
const SESSION = /^[a-f0-9-]{36}$/;
const refuse = (response, status, value) => response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value));

export function createInstalledRoutes({ consumer, project, managed, administrator, catalog, stateDirectory }) {
  const store = createInstalledStore(stateDirectory);
  let maintenance;
  const changes = createInstalledChanges({ consumer, project, onApplied: input => maintenance?.remember(input) });
  const reviewRemovals = createRemovalReview({ consumer, project, managed, administrator });
  maintenance = createInstalledMaintenance({ consumer, project, catalog, store, changes });

  async function handle(request, response, pathname) {
    if (pathname !== INSTALLED_ROUTE && pathname !== REMOVAL_ROUTE) return false;
    const host = request.headers.host;
    if (![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) ||
        request.headers['sec-fetch-site'] === 'cross-site' || request.headers.origin !== `http://${host}`) {
      refuse(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
      return true;
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
      refuse(response, 405, { status: 'refused', reason: 'Submit a JSON request from the Workbench.' });
      return true;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 262144) { refuse(response, 413, { status: 'refused', reason: 'Request too large.' }); return true; }
      chunks.push(chunk);
    }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks)); } catch { refuse(response, 400, { status: 'invalid', reason: 'Expected a JSON request.' }); return true; }
    const session = request.headers['x-aih-client'];
    try {
      if (pathname === REMOVAL_ROUTE) {
        const closed = new AbortController();
        response.once('close', () => closed.abort());
        const { http = 200, ...answer } = await reviewRemovals(input, closed.signal);
        return refuse(response, http, answer), true;
      }
      if (input?.area === 'changes') {
        if (input.action === 'read') return refuse(response, 200, await changes.read(input)), true;
        if (managed) { refuse(response, 403, { status: 'unavailable', code: 'MANAGED_PROJECT', reason: 'This host takes its project changes from an organization policy. Authored changes are read here but not prepared or applied.' }); return true; }
        if (!['prepare', 'apply', 'cancel'].includes(input.action)) return refuse(response, 400, { status: 'invalid', reason: 'Choose a change operation.' }), true;
        if (typeof session !== 'string' || !SESSION.test(session)) return refuse(response, 400, { status: 'invalid', reason: 'Open a current Workbench review session.' }), true;
        if (input.action === 'prepare') return refuse(response, 200, await changes.prepare({ ...input, session })), true;
        if (input.action === 'apply') return refuse(response, 200, await changes.apply({ id: input.id, reviewDigest: input.reviewDigest, confirmed: input.confirmed, allowPartial: input.allowPartial, session })), true;
        return refuse(response, 200, changes.cancel({ id: input.id, reviewDigest: input.reviewDigest, session })), true;
      }
      if (input?.area === 'maintenance') {
        const action = { overview: maintenance.overview, decide: maintenance.decide, trial: maintenance.trial, revisit: maintenance.revisit, clear: maintenance.clear }[input.action];
        if (!action) return refuse(response, 400, { status: 'invalid', reason: 'Choose a maintenance operation.' }), true;
        return refuse(response, 200, await action(input)), true;
      }
    } catch { return refuse(response, 502, { status: 'unavailable', reason: 'The installed-state request could not be completed.' }), true; }
    refuse(response, 400, { status: 'invalid', reason: 'Choose an installed-state area.' });
    return true;
  }
  return { handle, close: () => changes.close() };
}

