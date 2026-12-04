import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { selectedClientTarget } from '../workbench/client-target.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { currentClaim, preparedReview, projectInventory, reviewMatches, reviewOutcome } from './project-review.mjs';
import { buildProjectRequest, clientInstructions, operationModules, operationRefusal, previewProjectOperation,
  removalSelection, renderedClients, reviewDetails, sharedPluginRemoval } from './project-operations.mjs';
import { applyRefusal, preparedLimit } from './apply-guard.mjs';
import { projectLock, replacedInputs } from './project-lock.mjs';
import { pluginHomeApply, pluginSkillAction } from './plugin-home-apply.mjs';
import { projectNativeObservation } from './project-native.mjs';
import { affectedScope, catalogControls, heldControls, ordinaryInputsChanged, requestScope, staleInputs } from './project-request.mjs';
import { catalogClaimMatches, catalogRemainder, interruptedClaim, noInterruption, originalUnavailable, projectRecoveryMatches,
  projectRecoverySelection, reconcileRecoveryRemovals, removalUnconfirmed, reviewedRemainder, separatedSelection } from './recovery-records.mjs';

const unavailable = reason => ({ status: 'unavailable', reason });
const safePath = path => typeof path === 'string' && isAbsolute(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));

export function createApprovedPersonal({ consumer, catalog, sourceConsumer, project, recoveryRecords, home }) {
  let modules, review, generation = 0;
  const lock = projectLock(project);
  const homes = pluginHomeApply(home);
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
    inputs, privateInputs, resolutions, options = {}, homeAllowed }, interrupted) {
    if (!safePath(project) || binding !== project) return unavailable('Confirm the project folder configured on the host.');
    if (scope !== requestScope(scope)) return unavailable('Choose a project or user scope.');
    if (lock.busy) return unavailable('A different project operation is in progress.');
    lock.busy = true;
    review = undefined;
    const began = generation;
    let staging, ownInstructions, homeChange;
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
      const inventory = interrupted && await projectInventory(core, bound.project, scope);
      const recovery = interrupted && interruptedClaim(inventory, managementId, target.id);
      if (interrupted && !recovery) return noInterruption();
      if (interrupted && operation === 'install') {
        const record = reconcileRecoveryRemovals(interrupted.record, inventory);
        if (!record) return removalUnconfirmed();
        interrupted = { record };
      }
      if (operation !== 'install') {
        ownInstructions = await clientInstructions(catalog, target.id);
        const claim = recovery?.entry ?? await currentClaim(core, bound.project, target.id, managementId, scope, ownInstructions);
        if (!claim) return unavailable('This Core-managed item has no claim for the selected CLI in this project.');
        if (operation === 'update' && claim.claims?.some(owner => owner.cli !== target.id || owner.project !== bound.project)) {
          return unavailable('This installed item has multiple claims. An update must include all current owners.');
        }
        if (operation === 'remove' && sharedPluginRemoval(claim, target.id, bound.project, options)) {
          return unavailable('This plugin has multiple claims. Removing the whole plugin must include all current owners.');
        }
        if (home?.status === 'on' && !interrupted) {
          const action = await pluginSkillAction(core, { claim, project: bound.project, client: target.id, scope, options, managementId, operation, pin: home });
          homeChange = await homes.open(core, action, homeAllowed);
          if (homeChange?.problem) return homeChange.problem;
        }
      }
      let request, result, built, selection;
      if (operation === 'remove') {
        if (!core.prepareRemoval) return unavailable('Core does not publish removal preparation.');
        result = await core.prepareRemoval({ ...common, ...(recovery ? { removals: [recovery.selector] } : removalSelection(managementId, target.id, options, ownInstructions)) }, controls);
      } else {
        const source = await catalog();
        if (!source) return unavailable('Start the host with prepared Catalog inputs.');
        if (options.instructions) delete controls.catalog;
        staging = await mkdtemp(join(tmpdir(), 'aih-workbench-personal-'));
        const build = (items, options) => buildProjectRequest(operationModules(loadPublic, consumer, reader), { source, items, client, project: bound.project, scope, options,
          prepared: sourceConsumer, staging, common, inputs, resolutions, managementId: operation === 'update' ? managementId : undefined });
        built = await build(items, options);
        request = built.request;
        selection = projectRecoverySelection({ request, operation, client, items, options, privateInputs, resolutions });
        if (interrupted && !projectRecoveryMatches(interrupted.record, selection, recovery.entry, bound.project, directory)) return originalUnavailable();
        if (operation === 'update') {
          if (!core.prepareUpdate) return unavailable('Core does not publish update preparation.');
          result = await core.prepareUpdate({ target: { project: bound.project }, scope: common.scope, updates: [{ managementIds: [managementId], request }] }, controls);
        } else result = await core.prepare(request, controls);
        if (interrupted) {
          const { record } = interrupted;
          if (!await catalogClaimMatches(core, request, controls, result.review, recovery.entry, record)) return originalUnavailable();
          if (record.removed?.length) {
            const remainder = catalogRemainder(record, result.review, items, options, request);
            if (!remainder) return separatedSelection(record.removed, result.review);
            built = await build(remainder.items, remainder.options);
            request = built.request;
            result = await core.prepare(request, controls);
            if (!reviewedRemainder(record, result.review, managementId)) return separatedSelection(record.removed, result.review);
          }
        }
      }
      const prepared = preparedReview(result);
      const eligibleHome = homes.accepts(prepared, homeChange, contracts);
      const limit = !eligibleHome && preparedLimit(prepared, result.review, bound.project, built?.reviewOnly);
      if (limit) return { ...prepared, ...limit, project: bound.project, operation, scope, ...reviewDetails(built),
        affected: await affectedScope(core, { scope, project: bound.project, review: result.review }) };
      if (!['ready', 'partial'].includes(prepared.status) || !result.handle || typeof result.review?.reviewDigest !== 'string') {
        return { ...prepared, reason: prepared.reason ?? 'Core did not prepare an applicable change.', ...reviewDetails(built) };
      }
      if (began !== generation) return replacedInputs();
      const held = { session, review: result.review, id: randomUUID(), project: bound.project, directory, handle: result.handle,
        digest: result.review.reviewDigest, request, controls: heldControls(controls), recheck: built?.recheck, scope, partial: prepared.status === 'partial',
        selection, recoveryRecord: interrupted?.record, removedId: recovery && operation === 'remove' ? managementId : undefined,
        ...(eligibleHome && { home: homeChange }) };
      if (eligibleHome) {
        const problem = await homes.issue(held);
        if (problem) return { ...prepared, ...problem };
        if (began !== generation) return replacedInputs();
      }
      review = held;
      return { ...prepared, id: review.id, project: bound.project, operation, scope, ...reviewDetails(built),
        ...(eligibleHome && { home: { path: homeChange.path, direction: homeChange.direction, name: homeChange.name } }),
        affected: await affectedScope(core, { scope, project: bound.project, review: result.review }) };
    } catch (error) {
      return operationRefusal(error);
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (homeChange?.lock) homeChange.lock.busy = false;
      lock.busy = false;
    }
  }

  function cancel(binding) {
    if (lock.busy || !reviewMatches(review, binding)) return unavailable('Choose a current Core review to cancel.');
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
      const catalogModules = operationModules(loadPublic, consumer, reader);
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
      if (bound.status !== 'ok') return unavailable(bound.reason);
      const inventory = await projectInventory(core, bound.project, scope);
      return recoveryRecords ? await recoveryRecords.describe(inventory, 'vibe') : inventory;
    } catch { return unavailable('Core project ownership could not be read.'); }
  }

  async function observeNative({ binding, client }) {
    if (lock.busy || status().status !== 'configured' || binding !== project) return unavailable('Confirm the configured project before observing a client.');
    lock.busy = true;
    try {
      const [{api:core}, {api:contracts}, {api:harness}] = await load();
      const target = selectedClientTarget(harness, client);
      if (target?.surface !== 'cli') return unavailable('Choose a published Core CLI target.');
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason);
      return await projectNativeObservation({ consumer, core, harness, inventoryProject:bound.project, client:target.id });
    } catch { return unavailable('Core could not observe this client in the confirmed project.'); }
    finally { lock.busy = false; }
  }

  async function confirmHome({ id, reviewDigest, session, homeAllowed, ...input }) {
    if (lock.busy || !reviewMatches(review, { id, reviewDigest, session })) return unavailable('Choose a current Core review to confirm.');
    return homes.confirm(review, input, homeAllowed);
  }

  async function apply({ id, reviewDigest, session, confirmed, allowPartial, inputs, privateInputs, homeConfirmation, homeAllowed }) {
    if (lock.busy) return unavailable('A different project operation is in progress.');
    if (confirmed !== true || !reviewMatches(review, { id, reviewDigest, session })) {
      return unavailable('A current Core review and explicit confirmation are required.');
    }
    if (review.partial && allowPartial !== true) return unavailable('Explicitly approve the partial Core review to continue.');
    const unconfirmed = homes.unconfirmed(review, homeConfirmation);
    if (unconfirmed) return unconfirmed;
    const homeLock = review.home?.lock;
    if (homeLock?.busy) return unavailable('A change to this home is already in progress.');
    const selected = review;
    review = undefined;
    if (ordinaryInputsChanged(selected.request, inputs)) return staleInputs();
    lock.busy = true;
    if (homeLock) homeLock.busy = true;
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
      const limit = selected.home ? await homes.refusal(core, contracts, selected, homeAllowed) : applyRefusal(selected.review, selected.project);
      if (limit) return limit;
      const record = selected.recoveryRecord ?? (selected.selection && !Object.keys(privateInputs ?? {}).length && await recoveryRecords?.begin(core,
        bound.project, directory, [...new Set(selected.review.steps.map(step => step.managementId).filter(Boolean))], selected.selection).catch(() => undefined));
      if (selected.removedId) await recoveryRecords?.stageRemoval(record, selected.removedId);
      const result = await core.apply(selected.handle, { approved: true, origin: 'interactive', reviewDigest,
        ...(selected.partial && { allowPartial: true }) }, { ...selected.controls, ...(privateInputs && { privateInputs }) });
      const outcome = { ...reviewOutcome(result), ...(selected.home && { scope: selected.scope }) };
      if (result.completion === 'complete' && selected.removedId) await recoveryRecords?.removed(record, selected.removedId).catch(() => {});
      else if (result.completion === 'complete' || result.completion === 'rejected' && !selected.recoveryRecord) await recoveryRecords?.end(record).catch(() => {});
      else if (result.completion === 'incomplete' && !selected.removedId) await recoveryRecords?.noteRun(record, result.runId).catch(() => {});
      if (result.completion !== 'complete' || !selected.request) return outcome;
      outcome.scope = selected.scope;
      let verification;
      try { verification = await core.checkFiles(selected.request, { ...(selected.controls.catalog && { catalog: selected.controls.catalog }),
        ...(privateInputs && { privateInputs }) }); }
      catch { return { ...outcome, reason: 'Core completed application. Project file verification could not run.' }; }
      return { ...outcome, fileState: verification.fileState, diagnostics: verification.diagnostics ?? outcome.diagnostics };
    } catch {
      return unavailable('Core could not complete this project change. Check project files before preparing again.');
    } finally {
      if (homeLock) homeLock.busy = false;
      lock.busy = false;
    }
  }

  // A host that changes its Catalog inputs drops what was reviewed on them, and what is still being prepared.
  function close() {
    generation++;
    review = undefined;
  }

  return { close, status, prepare, preview, apply, cancel, confirmHome, inventory, observeNative };
}
