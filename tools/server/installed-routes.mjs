// One same-origin JSON endpoint for the installed-state panels: authored changes (personal hosts only) and maintenance
// decisions (both hosts). A host that takes its project's authority from an organization policy refuses authored changes.
// Beside it is the administrator's own review of what is installed in the host's folder, which applies nothing.
import { createInstalledChanges } from './installed-changes.mjs';
import { createInstalledMaintenance, createInstalledStore } from './installed-maintenance.mjs';
import { createRemovalReview } from './removal-review.mjs';
import { createRecoveryRecords, originalUnavailable } from './recovery-records.mjs';
import { reviewMatches } from './project-review.mjs';

export const INSTALLED_ROUTE = '/api/approved-installed';
export const REMOVAL_ROUTE = '/api/approved-removal-review';
const SESSION = /^[a-f0-9-]{36}$/;
const refuse = (response, status, value) => response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value));

export function createInstalledRoutes({ consumer, project, managed, administrator, catalog, stateDirectory,
  store = createInstalledStore(stateDirectory), recoveryRecords = createRecoveryRecords(store, project), projectApi, catalogItem, role }) {
  let maintenance, activeRecovery;
  const changes = createInstalledChanges({ consumer, project, recoveryRecords, onApplied: input => maintenance?.remember(input) });
  const reviewRemovals = createRemovalReview({ consumer, project, managed, administrator });
  maintenance = createInstalledMaintenance({ consumer, project, catalog, store, changes, recoveryRecords, managed });

  async function prepareRecovery(input, session) {
    const { binding, managementId, operation, scope, client, source } = input;
    if (!project || binding !== project || scope !== 'project' || !['finish', 'remove'].includes(operation) ||
        typeof managementId !== 'string' || !managementId || managementId.length > 128) {
      return { status: 'invalid', reason: 'Choose an interrupted install in the configured project to review.' };
    }
    const record = await recoveryRecords.get(managementId).catch(() => undefined);
    const selection = record?.selection;
    const finish = operation === 'finish';
    const authored = !managed && (selection?.kind === 'authored' || !finish && !client);
    const backend = authored ? changes : projectApi;
    if (activeRecovery) {
      const { backend, session, id, digest: reviewDigest } = activeRecovery;
      activeRecovery = undefined;
      await backend.cancel({ session, id, reviewDigest });
    }
    let prepared;
    if (authored) {
      prepared = await changes.recover({ binding, session, managementId, operation, record });
    } else if (finish) {
      if (!backend || selection?.kind !== 'project' || selection.mode !== (managed ? 'enterprise' : 'vibe') ||
          client && client !== selection.client) return originalUnavailable();
      const items = selection.itemIds.map(id => catalogItem?.(id));
      if (items.some(item => !item)) return originalUnavailable();
      prepared = await backend.prepare({ binding, scope, session, managementId, operation: 'install', items, files: [],
        client: selection.client, source: selection.source, options: selection.options, organizationFiles: selection.organizationFiles,
        leaveOut: selection.leaveOut }, { record });
      prepared = { ...prepared, client: selection.client };
    } else {
      if (!backend || typeof client !== 'string' || !client) {
        return { status: 'unavailable', reason: 'Choose the CLI for this install before reviewing removal.' };
      }
      const matching = selection?.kind === 'project' && selection.mode === (managed ? 'enterprise' : 'vibe') &&
        (selection.organizationFiles || selection.client === client);
      prepared = await backend.prepare({ binding, scope, session, managementId, operation: 'remove', items: [], files: [], client, source },
        { record: matching ? record : undefined });
    }
    if (prepared.id) activeRecovery = { id: prepared.id, digest: prepared.review.reviewDigest, session, backend, partial: prepared.status === 'partial' };
    return prepared;
  }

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
      if (input?.area === 'recovery') {
        if (await role?.(request) === 'admin') return refuse(response, 403, { status: 'unavailable', reason: 'Use the Enterprise User setup to recover this project under its organization policy.' }), true;
        if (typeof session !== 'string' || !SESSION.test(session)) return refuse(response, 400, { status: 'invalid', reason: 'Open a current Workbench review session.' }), true;
        if (input.action === 'prepare') return refuse(response, 200, await prepareRecovery(input, session)), true;
        const approval = { id: input.id, reviewDigest: input.reviewDigest, confirmed: input.confirmed, allowPartial: input.allowPartial, session };
        if (!reviewMatches(activeRecovery, approval)) return refuse(response, 200, { status: 'unavailable', reason: 'Open a current Core recovery review.' }), true;
        if (input.action === 'apply' && approval.confirmed === true && (!activeRecovery.partial || approval.allowPartial === true) || input.action === 'cancel') {
          const { backend } = activeRecovery;
          activeRecovery = undefined;
          return refuse(response, 200, await backend[input.action](approval)), true;
        }
        return refuse(response, 400, { status: 'invalid', reason: 'Choose an interrupted install in this project to review.' }), true;
      }
    } catch { return refuse(response, 502, { status: 'unavailable', reason: 'The installed-state request could not be completed.' }), true; }
    refuse(response, 400, { status: 'invalid', reason: 'Choose an installed-state area.' });
    return true;
  }
  return { handle, close: () => { activeRecovery = undefined; changes.close(); } };
}

