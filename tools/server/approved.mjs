import { isAbsolute } from 'node:path';
import { verificationFacts, verifyCatalogInputs } from '../workbench/catalog-verification.mjs';
import { createLocalCatalog } from '../workbench/local-catalog.mjs';
import { createApprovedPersonal } from './approved-personal.mjs';
import { createEnterprisePolicy } from './enterprise-core-policy.mjs';
import { createEnterpriseExecution } from './enterprise-core-execution.mjs';
import { createOrgSelfScan } from './org-self-scan.mjs';
import { createScanRuns } from './scan-runs.mjs';
import { createSourceAssociation } from './source-association.mjs';
import { readLeaveOut } from './organization-files.mjs';
import { authoredOperation, readProjectOptions } from './project-operations.mjs';
import { createProjectBatch } from './project-batch.mjs';
import { callServiceAsync as callService, HOST_CATALOG } from './service-client.mjs';
import { createToolHostCheck } from './tool-host-check.mjs';
import { managedRefused } from './managed-host.mjs';
import { createInstalledRoutes } from './installed-routes.mjs';
import { createInstalledStore } from './installed-maintenance.mjs';
import { createRecoveryRecords } from './recovery-records.mjs';

export async function createApprovedAdapter(consumerDir, { enterpriseGithub, summary, project = process.env.AIH_CONSUMER_PROJECT, inputs, stateDirectory, role, home, homeMember } = {}) {
  const toolConsumer = inputs?.directory ?? process.env.AIH_APPROVED_CATALOG_INPUTS ?? process.env.AIH_APPROVED_TOOL_CONSUMER ?? consumerDir;
  const versions = Object.fromEntries((summary?.packages ?? []).map(pkg => [pkg.name, pkg.version]));
  // One verified snapshot serves the planner, every service call and policy matching.
  const verification = inputs?.verification ?? (isAbsolute(toolConsumer) ? await verifyCatalogInputs({ consumer: consumerDir, directory: toolConsumer, versions }) : undefined);
  const verified = verification?.status === 'verified';
  const env = { ...inputs?.env, [HOST_CATALOG]: { directory: toolConsumer, ...(verified ? { snapshot: verification.snapshot } : { reason: verification?.reason }) } };
  const callServiceAsync = (dir, request) => callService(dir, request, { env });
  const published = await callServiceAsync(consumerDir, { op: 'approvedCatalog' });
  if (!published.ok) throw new Error(`Catalog interface could not load: ${published.error}`);
  if (published.state === 'legacy') return null;
  const items = new Map(published.items.map(item => [item.id, item]));
  const managedProject = enterpriseGithub?.hasDestination === true;
  const personalStatus = {
    status: 'unavailable',
    code: 'MANAGED_PROJECT',
    reason: 'This host uses an organization policy for project changes. Open the Enterprise User setup to review and apply changes.',
  };
  let planner, assessmentCheck, planInputs;
  const catalogPlanner = () => planner ??= isAbsolute(toolConsumer)
    ? createLocalCatalog(consumerDir, undefined, toolConsumer, versions, verification).catch(() => null) : Promise.resolve(null);
  // An organization policy names a Catalog commit. Inputs that were not checked against one cannot match it.
  const verifiedPlanner = async () => {
    const source = await catalogPlanner();
    if (!source || verified) return source;
    const reason = verification?.reason ?? 'The prepared Catalog data was not checked against its Git commit.';
    throw Object.assign(Error(reason), { policyState: 'inputs-unavailable', enterpriseStatus: 422,
      refusal: { status: 'unavailable', code: 'CATALOG_NOT_VERIFIED', reason } });
  };
  const store = createInstalledStore(stateDirectory);
  const recoveryRecords = createRecoveryRecords(store, project);
  const personal = createApprovedPersonal({ consumer: consumerDir, catalog: catalogPlanner,
    sourceConsumer: toolConsumer, project, recoveryRecords, home });
  const enterprise = createEnterpriseExecution({ consumer:consumerDir, catalog:verifiedPlanner,
    sourceConsumer:toolConsumer, project, recoveryRecords, home,
    readPolicy:enterpriseGithub && (() => enterpriseGithub.readPolicy()) });
  const batch = createProjectBatch({ project, managed: managedProject, item: id => items.get(id), createApi: folder => managedProject
    ? createEnterpriseExecution({ consumer: consumerDir, catalog: verifiedPlanner, sourceConsumer: toolConsumer, project: folder,
      readPolicy: () => enterpriseGithub.readPolicy() })
    : createApprovedPersonal({ consumer: consumerDir, catalog: catalogPlanner, sourceConsumer: toolConsumer, project: folder }) });
  const toolCheck = createToolHostCheck({ consumer: consumerDir, catalog: catalogPlanner, project,
    readPolicy: managedProject ? () => enterpriseGithub.readPolicy() : undefined });
  const policyHandlers = createEnterprisePolicy({consumer:consumerDir, published, summary, catalog:verifiedPlanner});
  const evidenceFor = async ids => {
    const chosen = ids.map(id => items.get(id)).filter(Boolean).slice(0, 256);
    const result = chosen.length ? await callServiceAsync(consumerDir, { op: 'policyEvidence', items: chosen.map(({ id, scanKey }) => ({ id, scanKey })) }) : { evidence: [] };
    return result.evidence ?? [];
  };
  // What a policy record states about its inputs comes from this host, never from the page.
  const recordFacts = async (selection, notes) => {
    const ids = [...new Set([...selection.items, ...notes.map(note => note.item),
      ...(selection.policyAuthoring?.rules ?? []).filter(rule => rule.kind === 'item').map(rule => rule.subject)])];
    const [evidence, identities] = await Promise.all([evidenceFor(ids), callServiceAsync(consumerDir, { op: 'inputIdentities' })]);
    const used = new Set([...ids.map(id => id.split('/')[0]), ...(selection.policyAuthoring?.rules ?? []).map(rule => rule.subject)]);
    return { evidence, catalog: identities.catalogPin ?? (({ repository, commit }) => ({ repository, commit }))((await verifiedPlanner()).catalog.data),
      sources: (identities.sources ?? []).filter(row => used.has(row.sha256)).map(({ framework, sha256, pins }) => ({ framework, sha256, pins })) };
  };
  const activate = () => enterpriseGithub?.setPolicyHandlers({ ...policyHandlers, evidenceFor,
    reviewPolicy: async (selection, compare) => policyHandlers.reviewPolicy(selection, compare && { ...compare, installed: await enterprise.installed() }),
    recordFacts, installed: () => enterprise.installed() });
  const installedRoutes = createInstalledRoutes({ consumer: consumerDir, project, managed: managedProject, catalog: catalogPlanner, store, recoveryRecords, role,
    projectApi: managedProject ? enterprise : personal, catalogItem: id => items.get(id),
    // A session's role is checked before any endpoint. The configured account needs publishing access as well.
    administrator: async () => (await enterpriseGithub.access()).canPropose === true });
  const invalidate = () => { personal.close(); installedRoutes.close(); void enterprise.close(); void batch.close(); };
  const catalog = { ...published, verification: verificationFacts(verification), items: published.items.map(({ scanKey, ...item }) => item) };
  const reply = (response, status, value) => response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  }).end(JSON.stringify(value));
  const scanRuns = createScanRuns({ consumerDir, stateDirectory, env, managed: managedProject, project, frameworks: (published.frameworks ?? []).map(({ id, name }) => ({ id, name })) });
  const selfScan = createOrgSelfScan({ consumerDir, enterpriseGithub, scanRuns, stateDirectory, env: inputs?.env });
  const association = createSourceAssociation({ consumerDir, scanRuns, project, env: inputs?.env });
  return {
    catalog: () => catalog,
    identities: { published, verification: verificationFacts(verification) },
    env,
    // Nothing reviewed on one set of Catalog inputs, or still being prepared on it, survives a change of set.
    activate() { invalidate(); activate(); },
    close: invalidate,
    async handle(request, response, pathname) {
      if (await installedRoutes.handle(request, response, pathname)) return true;
      if (await scanRuns.handle(request, response, pathname) || await selfScan.handle(request, response, pathname) || await association.handle(request, response, pathname)) return true;
      const importing = pathname === '/api/repository-scan-import';
      const evidenceAction = pathname === '/api/approved-evidence-action';
      const projectRoute = !home && pathname.endsWith('-confirm-home') ? null :
        /^\/api\/approved-(personal|enterprise)(?:-(prepare|plan|render-check|apply|cancel|inventory|observe-native|confirm-home))?$/.exec(pathname);
      const batchPath = /^\/api\/approved-batch-(prepare|apply|cancel)$/.exec(pathname)?.[1];
      const personalPath = projectRoute?.[1] === 'personal';
      const enterpriseImpact = pathname === '/api/approved-enterprise-impact';
      const enterprisePath = projectRoute?.[1] === 'enterprise';
      const projectApi = enterprisePath ? enterprise : personal;
      if (pathname !== '/api/repository-scan' && pathname !== '/api/approved-evidence' && pathname !== '/api/approved-assessments' &&
        pathname !== '/api/approved-tool-plan' && pathname !== '/api/approved-tool-host-check' && pathname !== '/api/approved-catalog-plan' &&
        !importing && !batchPath && !evidenceAction && !personalPath && !enterprisePath && !enterpriseImpact && !pathname.startsWith('/api/authoring-')) return false;
      const host = request.headers.host;
      if (![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) ||
        request.headers['sec-fetch-site'] === 'cross-site' ||
        (request.headers.origin && request.headers.origin !== `http://${host}`)) {
        reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
        return true;
      }
      if (enterpriseImpact && request.method === 'GET') {
        reply(response, 200, await enterprise.impact());
        return true;
      }
      if (request.method === 'GET' && projectRoute && !projectRoute[2]) {
        reply(response, 200, personalPath && managedProject ? personalStatus : projectApi.status());
        return true;
      }
      // Configuring a managed destination fixes the project's authority at startup,
      // including when the destination or its policy cannot be read.
      if (managedProject && managedRefused(pathname, request.method)) {
        reply(response, 403, personalStatus);
        return true;
      }
      if (request.method === 'GET' && projectRoute?.[2] === 'inventory') {
        const scope = new URL(request.url, `http://${host}`).searchParams.get('scope') ?? 'project';
        if (scope !== 'project' && scope !== 'user') reply(response, 400, { status:'invalid', reason:'Choose a project or user scope.' });
        else reply(response, 200, await projectApi.inventory(scope));
        return true;
      }
      if (pathname === '/api/repository-scan' || importing || batchPath || evidenceAction || personalPath || enterprisePath) {
        if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
          reply(response, 405, { reason: 'Submit a JSON request from the Workbench.' });
          return true;
        }
        if (request.headers.origin !== `http://${host}`) {
          reply(response, 403, { reason: 'Same-origin Workbench request required.' });
          return true;
        }
        const chunks = [];
        let size = 0;
        const limit = importing ? 24 * 1024 * 1024 : ['prepare', 'plan'].includes(projectRoute?.[2]) ? 1024 * 1024 : 65536;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > limit) { reply(response, 413, { reason: 'Request too large.' }); return true; }
          chunks.push(chunk);
        }
        let input;
        try {
          input = JSON.parse(Buffer.concat(chunks));
        } catch {
          reply(response, 400, { reason: 'Expected a JSON request.' });
          return true;
        }
        if (importing) {
          const result = await callServiceAsync(consumerDir, { op: 'importRepositoryScan', files: input?.files });
          reply(response, result.ok && result.status === 'read' ? 200 : 422,
            result.ok ? result : { reason: 'The public Scan reader could not open this report.' });
          return true;
        }
        if (evidenceAction) {
          const item = items.get(input?.item);
          if (!item || !input?.action) reply(response, 400, { status: 'invalid', reason: 'Choose an exact assessment action.' });
          else {
            const result = await callServiceAsync(consumerDir, { op: 'approvedEvidence', scanKey: item.scanKey,
              revision: input.revision, action: input.action });
            reply(response, result.ok ? 200 : 422, result.ok ? result : { status: 'failed', reason: 'The evidence action was refused.' });
          }
          return true;
        }
        if (batchPath) {
          const session = request.headers['x-aih-client'];
          if (typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session)) {
            reply(response, 400, { status: 'invalid', reason: 'Open a current Workbench review session.' });
          } else reply(response, 200, await batch[batchPath]({ ...input, session }));
          return true;
        }
        if (personalPath || enterprisePath) {
          const session = request.headers['x-aih-client'];
          const homeAllowed = async () => !managedProject || await Promise.resolve(homeMember?.(request)).catch(() => false) === true;
          if (typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session)) {
            reply(response, 400, { status: 'invalid', reason: 'Open a current Workbench review session.' });
            return true;
          }
          if (projectRoute[2] === 'prepare') {
            const ids = input?.items;
            const files = enterprisePath ? input?.files : [];
            const organizationFiles = enterprisePath && input?.organizationFiles === true;
            const leaveOut = organizationFiles ? readLeaveOut(input.leaveOut) : [];
            const selection = Array.isArray(ids) ? ids.map(id => items.get(id)) : [];
            const options = readProjectOptions(input);
            const authored = authoredOperation(options);
            const { operation = 'install', managementId, scope, inputs, privateInputs, resolutions } = input ?? {};
            const validOperation = operation === 'install' ||
              (['remove', 'update'].includes(operation) && typeof managementId === 'string' && managementId.length <= 128 &&
                !organizationFiles && files?.length === 0 && (operation === 'update' ? !options?.recipe : !authored));
            const validSelection = options && leaveOut && Array.isArray(ids) && Array.isArray(files) && selection.length <= 64 &&
              new Set(ids).size === ids.length && selection.every(Boolean) &&
              (authored ? !selection.length && !files.length && !organizationFiles
                : operation === 'remove' ? !selection.length : Boolean(selection.length || files.length || organizationFiles));
            if (!validOperation || !validSelection) {
              reply(response, 400, { status:'invalid', reason:'Choose exact Catalog items, supporting files, or a managed claim to review.' });
            } else reply(response, 200, await projectApi.prepare({ items:selection, files, organizationFiles, leaveOut, operation, managementId,
              client:input.client, binding:input.binding, source:input.source, session, scope, inputs, privateInputs, resolutions, options, homeAllowed }));
          } else if (['plan', 'render-check'].includes(projectRoute[2])) {
            const options = readProjectOptions(input);
            const selection = Array.isArray(input?.items) && input.items.length <= 64 ? input.items.map(id => items.get(id)) : [undefined];
            const targets = input?.clients;
            if (!options || selection.some(item => !item) || Boolean(selection.length) === Boolean(options.recipe || options.folder) ||
                !Array.isArray(targets) || !targets.length || targets.length > 8 || new Set(targets).size !== targets.length ||
                targets.some(id => typeof id !== 'string') || !['project', 'user'].includes(input.scope ?? 'project')) {
              reply(response, 400, { status:'invalid', reason:'Choose exact Catalog items, a recipe or a project folder, and the CLI targets to preview.' });
            } else reply(response, 200, await projectApi.preview({ items:selection, clients:targets, scope:input.scope, options,
              rendered:projectRoute[2] === 'render-check' }));
          } else if (projectRoute[2] === 'apply') {
            reply(response, 200, await projectApi.apply({ id:input?.id, reviewDigest:input?.reviewDigest,
              confirmed:input?.confirmed, allowPartial:input?.allowPartial, inputs:input?.inputs, privateInputs:input?.privateInputs, session,
              homeConfirmation:input?.homeConfirmation, homeAllowed }));
          } else if (projectRoute[2] === 'confirm-home') {
            reply(response, 200, await projectApi.confirmHome({ id:input?.id, reviewDigest:input?.reviewDigest, home:input?.home,
              confirmed:input?.confirmed, code:input?.code, session, homeAllowed }));
          } else if (projectRoute[2] === 'cancel') {
            reply(response, 200, await projectApi.cancel({ id:input?.id, reviewDigest:input?.reviewDigest, session }));
          } else if (projectRoute[2] === 'observe-native') {
            reply(response, 200, await projectApi.observeNative({ binding:input?.binding, client:input?.client, source:input?.source }));
          } else reply(response, 405, { status:'invalid', reason:'Choose a project setup operation.' });
          return true;
        }
        if (!input || typeof input !== 'object') reply(response, 400, {reason:'Choose a Scan source.'});
        else {
          const result = await scanRuns.run(input);
          reply(response, result.status === 'unavailable' ? 422 : 200, result);
        }
        return true;
      }
      if (request.method === 'GET' && pathname === '/api/authoring-catalog') {
        reply(response, 200, catalog);
      } else if (request.method === 'GET' && pathname === '/api/approved-catalog-plan') {
        const params = new URL(request.url, `http://${host}`).searchParams;
        const ids = params.getAll('item');
        const selected = ids.map(id => items.get(id));
        if (!ids.length || ids.length > 64 || new Set(ids).size !== ids.length || selected.some(item => !item)) {
          reply(response, 400, { status: 'unavailable', reason: 'Choose exact items from the current Catalog.' });
          return true;
        }
        const source = await catalogPlanner();
        if (!source) {
          reply(response, 409, { status: 'unavailable', reason: 'A prepared consumer with pinned Catalog inputs is required.' });
          return true;
        }
        try {
          const { response: result } = source.prepareSelection(selected, params.get('client'));
          const pin = source.planning.data;
          const used = new Set((result.plan.plan ?? []).flatMap(step => step.from?.sourceId ? [step.from.sourceId] : []));
          const frameworks = new Set(selected.map(item => item.framework));
          planInputs ??= callServiceAsync(consumerDir, { op: 'inputIdentities' });
          const { sources = [], profiles = [] } = await planInputs;
          reply(response, 200, { status: result.plan.status, source: pin, verification: verificationFacts(verification), pins: { catalog: pin,
            sources: sources.filter(row => frameworks.has(row.sha256)).map(row => ({ framework: row.framework, sha256: row.sha256,
              pins: row.pins.filter(pin => used.has(pin.id) || pin.commit) })),
            packages: (summary?.packages ?? []).map(({ name, version, sha256, commit }) => ({ name, version, sha256, commit })),
            profiles: profiles.filter(row => row.id === params.get('client')) }, ...result });
        } catch (error) {
          const invalid = error.code === 'CATALOG_INPUT_INVALID';
          reply(response, invalid ? 400 : 500, { status: 'unavailable', reason: invalid ? error.message : 'Catalog could not preview this setup.' });
        }
      } else if (request.method === 'GET' && pathname === '/api/approved-tool-plan') {
        const params = new URL(request.url, `http://${host}`).searchParams;
        const ids = params.getAll('item');
        const selected = ids.map(id => items.get(id));
        if (!ids.length || ids.length > 16 || new Set(ids).size !== ids.length ||
          selected.some(item => item?.kind !== 'ai-setup')) {
          reply(response, 400, { status: 'unavailable', reason: 'Select exact Tool Setup recipes from this Catalog.' });
          return true;
        }
        const source = await catalogPlanner();
        if (!source) {
          reply(response, 409, { status: 'unavailable', reason: 'A prepared consumer with pinned Catalog recipe inputs is required to preview tool setup.' });
          return true;
        }
        try {
          reply(response, 200, source.previewTools(selected, params.get('client'), params.get('platform'), params.getAll('upstream')));
        } catch (error) {
          const invalid = error.code === 'CATALOG_INPUT_INVALID';
          reply(response, invalid ? 400 : 500, { status: 'unavailable', reason: invalid ? error.message : 'Catalog could not preview this tool setup.' });
        }
      } else if (request.method === 'GET' && pathname === '/api/approved-tool-host-check') {
        const params = new URL(request.url, `http://${host}`).searchParams;
        const ids = params.getAll('item');
        const selected = ids.map(id => items.get(id));
        const platform = params.get('platform');
        // Asking Core to prepare is more than a read, so the request must come from this Workbench page.
        if (request.headers.origin !== `http://${host}` && request.headers['sec-fetch-site'] !== 'same-origin') {
          reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
          return true;
        }
        if (!ids.length || ids.length > 16 || new Set(ids).size !== ids.length || selected.some(item => item?.kind !== 'ai-setup') ||
          !/^(windows|darwin|linux)-(x64|arm64)$/.test(platform ?? '') || typeof params.get('client') !== 'string') {
          reply(response, 400, { status: 'unavailable', reason: 'Select exact Tool Setup recipes, a CLI target and a platform.' });
          return true;
        }
        reply(response, 200, await toolCheck.check({ items: selected, client: params.get('client'), platform, upstream: params.getAll('upstream') }));
      } else if (request.method === 'GET' && pathname === '/api/approved-assessments') {
        assessmentCheck ??= callServiceAsync(consumerDir, { op: 'approvedAssessments',
          items: published.items.map(({ id, scanKey }) => ({ id, scanKey })) });
        const result = await assessmentCheck;
        if (!result.ok) assessmentCheck = undefined;
        reply(response, 200, result.ok ? result : { status: 'unavailable', reason: 'The public Scan reader could not summarize these assessments.' });
      } else if (request.method === 'GET' && pathname === '/api/approved-evidence') {
        const params = new URL(request.url, `http://${host}`).searchParams;
        const item = items.get(params.get('item'));
        if (!item) reply(response, 404, { status: 'unavailable', reason: 'This exact Catalog item is unavailable.' });
        else {
          const file = params.get('file');
          const revision = params.has('revision') ? Number(params.get('revision')) : undefined;
          const original = file ? { file, sha256: params.get('sha256'), fileSha256: params.get('fileSha256') } : undefined;
          const result = await callServiceAsync(consumerDir, { op: 'approvedEvidence', itemId: item.id, scanKey: item.scanKey, revision, original });
          if (file && result.status === 'read') {
            response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store',
              'content-disposition': 'attachment', 'x-content-type-options': 'nosniff' }).end(Buffer.from(result.bytes, 'base64'));
          } else reply(response, file ? 409 : 200, result.ok ? result : { status: 'failed', reason: 'The Scan reader could not run.' });
        }
      } else reply(response, 409, { status: 'unavailable', reason: 'This Workbench host exposes read-only Catalog and evidence.' });
      return true;
    },
  };
}
