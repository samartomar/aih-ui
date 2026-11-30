import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { catalogInstallReason, verifiedCatalogFiles } from '../workbench/catalog-install.mjs';
import { selectedClientTarget } from '../workbench/client-target.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { currentClaim, preparedReview, projectInventory, reviewMatches, reviewOutcome } from './project-review.mjs';
import { authoredOperation, buildProjectRequest, catalogControls, clientInstructions, loadOperationModules, operationRefusal,
  previewProjectOperation, removalSelection, clientProgramReview, runsClientProgram, renderedClients, reviewDetails } from './project-operations.mjs';
import { projectNativeObservation } from './project-native.mjs';

const unavailable = reason => ({ status: 'unavailable', reason });
const safePath = path => typeof path === 'string' && isAbsolute(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));

export function createApprovedPersonal({ consumer, catalog, sourceConsumer, project }) {
  let modules, review, processing = false;
  const load = () => modules ??= Promise.all([
    loadPublic(consumer, '@aihq/core', '.'),
    loadPublic(consumer, '@aihq/core', './contracts'),
    loadPublic(consumer, '@aihq/core', './harness'),
    loadPublic(consumer, '@aihq/catalog', './reader'),
  ]);
  const check = (core, contracts) => checkProjectFolder(project, {
    coreState: { resolveStateLocation: core.resolveStateLocation, stateLocation: contracts.stateLocation },
  });

  function status() {
    return safePath(project) ? { status: 'configured', project } : unavailable('Start the host with an approved local project folder.');
  }

  async function prepare({ items, client, binding, session, scope = 'project', operation = 'install', managementId,
    inputs, privateInputs, resolutions, options = {} }) {
    if (!safePath(project) || binding !== project) return unavailable('Confirm the project folder configured on the host.');
    if (scope !== 'project') return unavailable('This host prepares project changes. A user-scope selection requires a separate Core review.');
    if (processing) return unavailable('A different project operation is in progress.');
    processing = true;
    review = undefined;
    let staging, ownInstructions;
    try {
      const [{ api: core }, { api: contracts }, { api: harness }, { api: reader, version }] = await load();
      if (['prepare', 'apply', 'checkFiles'].some(operation => typeof core[operation] !== 'function')) {
        return unavailable('The installed Core must publish preparation, application, and file verification.');
      }
      const target = selectedClientTarget(harness, client);
      if (target?.surface !== 'cli') return unavailable('Choose a published Core CLI target.');
      const bound = await check(core, contracts);
      if (bound.status !== 'ok' || !safePath(bound.project)) return unavailable(bound.reason ?? 'The project folder is unavailable.');
      const directory = await stat(bound.project, { bigint: true });
      const controls = { logging: 'off', catalog: catalogControls(reader, version), ...(privateInputs && { privateInputs }) };
      const common = { mode: 'vibe', scope, target: { project: bound.project, client: target } };
      if (operation !== 'install') {
        ownInstructions = await clientInstructions(catalog, target.id);
        const claim = await currentClaim(core, bound.project, target.id, managementId, scope, ownInstructions);
        if (!claim) return unavailable('This Core-managed item has no claim for the selected CLI in this project.');
        if (operation === 'update' && claim.claims?.some(owner => owner.cli !== target.id || owner.project !== bound.project)) {
          return unavailable('This installed item has multiple claims. An update must include all current owners.');
        }
      }
      let request, result, built;
      if (operation === 'remove') {
        if (!core.prepareRemoval) return unavailable('Core does not publish removal preparation.');
        result = await core.prepareRemoval({ ...common, ...removalSelection(managementId, target.id, options, ownInstructions) }, controls);
      } else {
        const source = await catalog();
        if (!source) return unavailable('Start the host with prepared Catalog inputs.');
        if (options.instructions) delete controls.catalog;
        if (authoredOperation(options) || items.every(item => item.kind !== 'ai-setup')) {
          const catalogModules = await loadOperationModules(loadPublic, consumer, reader);
          staging = await mkdtemp(join(tmpdir(), 'aih-workbench-personal-'));
          built = await buildProjectRequest(catalogModules, { source, items, client, project: bound.project, scope, options,
            prepared: sourceConsumer, staging, common, inputs, resolutions, managementId: operation === 'update' ? managementId : undefined });
          request = built.request;
        } else {
          const { response, requestParts } = source.prepareSelection(items, client);
          const refusal = catalogInstallReason(requestParts);
          if (refusal) return { ...unavailable(response.plan.reason ?? refusal), diagnostics: response.plan.problems ?? [] };
          let sourceCache;
          if (requestParts.plan.plan.some(step => step.from)) {
            try {
              const cached = JSON.parse(await readFile(join(sourceConsumer, 'source-cache.json'), 'utf8'));
              sourceCache = { ...cached, files: cached.files.map(file => ({ ...file,
                bytes: typeof file.bytes?.data === 'string' ? Buffer.from(file.bytes.data, 'base64') : undefined })) };
            } catch { return unavailable('The prepared Catalog source cache is unavailable.'); }
          }
          staging = await mkdtemp(join(tmpdir(), 'aih-workbench-personal-'));
          const files = await verifiedCatalogFiles(requestParts, { root: staging, sourceCache, allowNetwork: false });
          request = { ...requestParts, ...common, schema: 'urn:aihq:core:plan-request:0.1.0', files,
            ...(inputs && { inputs }), ...(resolutions && { resolutions }) };
        }
        if (operation === 'update') {
          if (!core.prepareUpdate) return unavailable('Core does not publish update preparation.');
          result = await core.prepareUpdate({ target: { project: bound.project }, scope: common.scope, updates: [{ managementIds: [managementId], request }] }, controls);
        } else result = await core.prepare(request, controls);
      }
      const prepared = preparedReview(result);
      if (runsClientProgram(result.review)) return { ...prepared, ...clientProgramReview, project: bound.project, scope, ...reviewDetails(built) };
      if (!['ready', 'partial'].includes(prepared.status) || !result.handle || typeof result.review?.reviewDigest !== 'string') {
        return { ...prepared, reason: prepared.reason ?? 'Core did not prepare an applicable change.' };
      }
      review = { session, id: randomUUID(), project: bound.project, directory, handle: result.handle,
        digest: result.review.reviewDigest, request, controls, recheck: built?.recheck, scope, partial: prepared.status === 'partial' };
      return { ...prepared, id: review.id, project: bound.project, operation, scope, ...reviewDetails(built) };
    } catch (error) {
      return operationRefusal(error);
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      processing = false;
    }
  }

  function cancel(binding) {
    if (processing || !reviewMatches(review, binding)) return unavailable('Choose a current Core review to cancel.');
    review = undefined;
    return { status: 'cancelled' };
  }

  async function preview({ items, clients, scope = 'project', options = {}, rendered = false }) {
    if (!safePath(project)) return unavailable('Start the host with an approved local project folder.');
    let staging;
    try {
      const [{ api: core }, { api: contracts }, { api: harness }, { api: reader }] = await load();
      if (clients.some(client => selectedClientTarget(harness, client)?.surface !== 'cli')) return unavailable('Choose published Core CLI targets.');
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason);
      const source = await catalog();
      if (!source) return unavailable('Start the host with prepared Catalog inputs.');
      const catalogModules = await loadOperationModules(loadPublic, consumer, reader);
      const shared = { source, items, project: bound.project, scope, options };
      if (!rendered) return { ...await previewProjectOperation(catalogModules, { ...shared, clients }), project: bound.project };
      staging = await mkdtemp(join(tmpdir(), 'aih-workbench-personal-'));
      return await renderedClients(catalogModules, { ...shared, clients, prepared: sourceConsumer, staging });
    } catch (error) {
      return operationRefusal(error);
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function inventory(scope) {
    if (status().status !== 'configured') return status();
    try {
      const [{ api: core }, { api: contracts }] = await load();
      const bound = await check(core, contracts);
      return bound.status === 'ok' ? await projectInventory(core, bound.project, scope) : unavailable(bound.reason);
    } catch { return unavailable('Core project ownership could not be read.'); }
  }

  async function observeNative({ binding, client }) {
    if (processing || status().status !== 'configured' || binding !== project) return unavailable('Confirm the configured project before observing a client.');
    processing = true;
    try {
      const [{api:core}, {api:contracts}, {api:harness}] = await load();
      const target = selectedClientTarget(harness, client);
      if (target?.surface !== 'cli') return unavailable('Choose a published Core CLI target.');
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason);
      return await projectNativeObservation({ consumer, core, harness, inventoryProject:bound.project, client:target.id });
    } catch { return unavailable('Core could not observe this client in the confirmed project.'); }
    finally { processing = false; }
  }

  async function apply({ id, reviewDigest, session, confirmed, allowPartial }) {
    if (processing) return unavailable('A different project operation is in progress.');
    if (confirmed !== true || !reviewMatches(review, { id, reviewDigest, session })) {
      return unavailable('A current Core review and explicit confirmation are required.');
    }
    if (review.partial && allowPartial !== true) return unavailable('Explicitly approve the partial Core review to continue.');
    const selected = review;
    review = undefined;
    processing = true;
    try {
      const [{ api: core }, { api: contracts }] = await load();
      const bound = await check(core, contracts);
      if (bound.status !== 'ok' || bound.project !== selected.project) return unavailable('The reviewed project folder changed. Prepare again.');
      const directory = await stat(bound.project, { bigint: true });
      if (directory.dev !== selected.directory.dev || directory.ino !== selected.directory.ino) {
        return unavailable('The reviewed project folder was replaced. Prepare again.');
      }
      if (selected.recheck && !await selected.recheck()) {
        return { status: 'rejected', reason: 'The reviewed folder content changed. Prepare again.', diagnostics: [{ code: 'REVIEW_STALE', changed: 'source' }] };
      }
      const result = await core.apply(selected.handle, { approved: true, origin: 'interactive', reviewDigest,
        ...(selected.partial && { allowPartial: true }) }, selected.controls);
      const outcome = reviewOutcome(result);
      if (result.completion !== 'complete' || !selected.request) return outcome;
      outcome.scope = selected.scope;
      let verification;
      try { verification = await core.checkFiles(selected.request, selected.controls.catalog && { catalog: selected.controls.catalog }); }
      catch { return { ...outcome, reason: 'Core completed application. Project file verification could not run.' }; }
      return { ...outcome, fileState: verification.fileState, diagnostics: verification.diagnostics ?? outcome.diagnostics };
    } catch {
      return unavailable('Core could not complete this project change. Check project files before preparing again.');
    } finally { processing = false; }
  }

  return { status, prepare, preview, apply, cancel, inventory, observeNative };
}
