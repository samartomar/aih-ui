import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { selectedClientTarget } from '../workbench/client-target.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { personalFileChange, validPersonalFile } from './enterprise-core-policy.mjs';
import { projectRepository } from './project-repository.mjs';
import { publicMessage } from './public-message.mjs';
import { currentClaim, preparedReview, projectInventory, reviewMatches, reviewOutcome } from './project-review.mjs';
import { buildProjectRequest, clientInstructions, operationModules, operationRefusal, planContents, previewProjectOperation,
  removalSelection, renderedClients, reviewDetails, sharedPluginRemoval, unpermittedItems } from './project-operations.mjs';
import { fileManagementId, groupReviewProblem, leftOutRefusal, organizationRemovalSelector, organizationRequest, organizationSet, statedGroups, unstatedSet } from './organization-files.mjs';
import { applyRefusal, ownContentDenials, preparedLimit } from './apply-guard.mjs';
import { projectLock, replacedInputs } from './project-lock.mjs';
import { pluginHomeApply, pluginSkillAction } from './plugin-home-apply.mjs';
import { projectNativeObservation } from './project-native.mjs';
import { affectedScope, catalogControls, heldControls, ordinaryInputsChanged, requestScope, staleInputs } from './project-request.mjs';
import { catalogClaimMatches, catalogRemainder, changeRecoveryReviewMatches, changeRecoverySetMatches, interruptedClaim, noInterruption, originalUnavailable, projectRecoveryMatches,
  projectRecoverySelection, reconcileRecoveryRemovals, removalUnconfirmed, reviewedRemainder, separatedSelection } from './recovery-records.mjs';

const unavailable = reason => ({status:'unavailable',reason});
const safePath = path => typeof path === 'string' && isAbsolute(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
const sourceIdentity = source => JSON.stringify([source.repository, source.baseBranch, source.path, source.commitSha, source.blobSha]);
const stale = reason => ({status:'rejected', reason, diagnostics:[{code:'REVIEW_STALE', changed:'policy'}]});

export function createEnterpriseExecution({ consumer, catalog, sourceConsumer, project, readPolicy, repository = projectRepository(), recoveryRecords, home }) {
  let modules, review, generation = 0;
  const lock = projectLock(project);
  const homes = pluginHomeApply(home, { enterprise: true });
  const load = () => modules ??= Promise.all([
    loadPublic(consumer, '@aihq/core', '.'),
    loadPublic(consumer, '@aihq/core', './contracts'),
    loadPublic(consumer, '@aihq/core', './harness'),
    loadPublic(consumer, '@aihq/catalog', './reader'),
  ]);
  const check = (core, contracts) => checkProjectFolder(project, {
    coreState: {resolveStateLocation:core.resolveStateLocation, stateLocation:contracts.stateLocation},
  });
  const cleanup = directory => directory && rm(directory, {recursive:true,force:true}).catch(() => {});

  function status() {
    return safePath(project) && readPolicy ? {status:'configured',project} :
      unavailable('Start the host with a managed GitHub policy source and an approved local project folder.');
  }

  async function drop() {
    const active = review;
    review = undefined;
    await cleanup(active?.staging);
  }

  // A host that changes its Catalog inputs drops what was reviewed on them, and what is still being prepared.
  function close() {
    generation++;
    return drop();
  }

  async function prepare({ items, files, organizationFiles, leaveOut = [], client, binding, source, session, scope = 'project',
    operation = 'install', managementId, inputs, privateInputs, resolutions, options = {}, homeAllowed }, interrupted) {
    if (status().status !== 'configured' || binding !== project) return unavailable('Confirm the project folder configured on this Enterprise host.');
    if (scope !== requestScope(scope)) return unavailable('Choose a project or user scope.');
    if (scope === 'user' && (files.length || organizationFiles)) return unavailable('Supporting files are placed in a project.');
    if (options.removalChoice === 'switch-off' && (home?.status !== 'on' || scope !== 'user')) {
      return unavailable('Switching off one plugin item changes user-wide client settings. A host with an organization policy does not prepare it.');
    }
    if (lock.busy) return unavailable('A different Enterprise project operation is in progress.');
    lock.busy = true;
    const began = generation;
    let staging, ownInstructions, homeChange;
    try {
      await drop();
      const [{api:core}, {api:contracts}, {api:harness}, {api:reader,version}] = await load();
      if (typeof core.prepare !== 'function' || typeof core.apply !== 'function') {
        return unavailable('The installed Core does not provide native preparation and application.');
      }
      const target = selectedClientTarget(harness, client);
      if (target?.surface !== 'cli') return unavailable('Choose a published Core CLI target.');
      const bound = await check(core, contracts);
      if (bound.status !== 'ok' || !safePath(bound.project)) return unavailable(bound.reason ?? 'The project folder is unavailable.');
      const directory = await stat(bound.project, {bigint:true});
      const managed = await readPolicy();
      if (managed.status !== 'ready' || typeof managed.text !== 'string') return unavailable('Read the managed organization policy before preparing changes.');
      if (!source || !managed.source || sourceIdentity(source) !== sourceIdentity(managed.source)) {
        return stale('The managed organization revision changed. Refresh it before preparing changes.');
      }

      staging = await mkdtemp(join(tmpdir(), 'aih-workbench-enterprise-'));
      const policyPath = join(staging, 'organization.json');
      await writeFile(policyPath, managed.text, {flag:'wx',mode:0o600});
      const controls = {
        logging:'off', organization:{provider:'local',path:policyPath}, ...(privateInputs && { privateInputs }),
      };
      const common = { mode:'enterprise', scope, target:{project:bound.project, client:target, ...(repository && {repository})} };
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
        if (options.removalChoice === 'switch-off' && !homeChange) {
          return unavailable('Choose a recorded Codex skill in a home enabled for this Enterprise User.');
        }
      }
      let request, result, built, set, buildCatalog;
      if (organizationFiles) {
        if (items.length || files.length) return unavailable('Review the organization files on their own.');
        files = managed.selection?.files?.filter(file => file.clients?.includes(target.id)) ?? [];
        if (!files.length) return unavailable('This revision has no organization files to prepare.');
      }
      if (operation === 'remove') {
        if (!core.prepareRemoval) return unavailable('Core does not publish removal preparation.');
        const selector = recovery && (await organizationRemovalSelector(contracts, JSON.parse(managed.text), managed.selection?.files, target.id, recovery.entry) ?? recovery.selector);
        result = await core.prepareRemoval({ ...common, ...(selector ? { removals: [selector] } : removalSelection(managementId, target.id, options, ownInstructions)) }, controls);
      } else if (files.length) {
        if (items.length || files.length > (organizationFiles ? 16 : 8) || files.some(file => !validPersonalFile(file)) ||
          new Set(files.map(file => file.name.toLowerCase())).size !== files.length) {
          return unavailable('Use uniquely named supporting text files and review them separately from Catalog content.');
        }
        request = { ...common, schema:'urn:aihq:core:change-request:0.1.0', changes:files.map(({name,text}) => ({
          managementId:fileManagementId(name, 'personal-file-'), change:personalFileChange, inputs:{name,text}, requires:[],
        })), ...(resolutions && { resolutions }) };
        if (organizationFiles) {
          set = await organizationSet(core, {contracts, document:JSON.parse(managed.text), project:bound.project,
            policyFiles:managed.selection.files, files, leaveOut});
          Object.assign(request, organizationRequest(set));
          const refused = await leftOutRefusal(core, {common, leftOut:set.leftOut, controls});
          if (refused) return {...refused, project:bound.project, operation, scope};
        }
      } else {
        if (!options.instructions) controls.catalog = catalogControls(reader, version);
        const catalogSource = await catalog();
        if (!catalogSource) return unavailable('Start the host with prepared Catalog inputs.');
        buildCatalog = (items, options) => buildProjectRequest(operationModules(loadPublic, consumer, reader), { source:catalogSource, items, client, project:bound.project, scope, options,
          prepared:sourceConsumer, staging, common, inputs, resolutions, managementId:operation === 'update' ? managementId : undefined });
        built = await buildCatalog(items, options);
        request = built.request;
        const own = options.folder ? ownContentDenials(JSON.parse(managed.text), request) : [];
        if (own.length) return { status:'blocked', code:'AUTHORITY_DENIED',
          reason:'The organization policy does not permit every item of this folder.', diagnostics:own };
        const refused = unpermittedItems(catalogSource, request, managed.selection, target.id, options);
        if (refused.length) return { status:'blocked', code:'AUTHORITY_DENIED', reason:'The organization policy does not permit every item this change needs.',
          diagnostics:refused.map(item => ({ code:'AUTHORITY_DENIED', path:item, message:'No permit for this item and CLI.' })) };
      }
      if (operation === 'update') {
        if (!core.prepareUpdate) return unavailable('Core does not publish update preparation.');
        result = await core.prepareUpdate({ target: { project: bound.project }, scope: common.scope, updates:[{ managementIds:[managementId], request }] }, controls);
      } else if (!result) result = await core.prepare(request, controls);
      let problem = set && result.review ? groupReviewProblem(result.review, set) : null;
      if (problem?.kind === 'other' && set.stated && !set.leftOut.length) {
        // Core would remove a file nobody left out: the same files are asked for again with every group left as it is.
        set = unstatedSet(set);
        request = {...request};
        delete request.groups;
        result = await core.prepare(request, controls);
        problem = result.review ? groupReviewProblem(result.review, set) : null;
      }
      const selection = projectRecoverySelection({ request, operation, client, items, options, source: managed.source,
        organizationFiles, leaveOut, privateInputs, resolutions });
      if (interrupted && operation === 'install') {
        const { record } = interrupted;
        if (!projectRecoveryMatches(record, selection, recovery.entry, bound.project, directory)) return originalUnavailable();
        if (selection.organizationFiles) {
          if (!changeRecoverySetMatches(record, inventory)) return originalUnavailable();
          const { change } = request.changes.find(entry => entry.managementId === managementId) ?? {};
          const identity = change && await contracts.deriveChangeIdentity({ change });
          if (identity?.status !== 'ok' || identity.changeIdentity !== recovery.entry.change.identity) return originalUnavailable();
        } else if (!await catalogClaimMatches(core, request, controls, result.review, recovery.entry, record)) return originalUnavailable();
        if (record.removed?.length) {
          if (selection.organizationFiles) {
            const remainingChanges = request.changes.filter(change => !record.removed.includes(change.managementId));
            const remainingGroups = request.groups?.map(group => ({ ...group, members: group.members.filter(id => !record.removed.includes(id)) }));
            request = { ...request, changes: remainingChanges, ...(remainingGroups && { groups: remainingGroups }) };
            set = { ...set, kept: set.kept.filter(file => !record.removed.includes(fileManagementId(file.name))),
              members: set.members.filter(member => !record.removed.includes(member.managementId)) };
          } else {
            const remainder = catalogRemainder(record, result.review, items, options, request);
            if (!remainder) return separatedSelection(record.removed, result.review);
            built = await buildCatalog(remainder.items, remainder.options);
            request = built.request;
          }
          result = await core.prepare(request, controls);
          if (!reviewedRemainder(record, result.review, managementId)) return separatedSelection(record.removed, result.review);
          problem = set && result.review ? groupReviewProblem(result.review, set) : null;
        }
        if (selection.organizationFiles && !changeRecoveryReviewMatches(record, inventory, result.review)) return originalUnavailable();
      }
      const prepared = preparedReview(result);
      const groups = set ? statedGroups(set) : {};
      if (problem && (['ready', 'partial'].includes(prepared.status) || problem.kind === 'other')) {
        return {...unavailable(problem.reason), project:bound.project, operation, scope};
      }
      if (homeChange && prepared.status === 'ready' && !homes.hasAdmission(prepared.review, homeChange)) {
        return { ...prepared, project: bound.project, source: managed.source, operation, scope,
          status: 'review-only', code: 'CORE_PLUGIN_POLICY_UNAVAILABLE',
          reason: 'This Core did not report organization admission for the specific Codex skill change.' };
      }
      const eligibleHome = homes.accepts(prepared, homeChange, contracts);
      const limit = !eligibleHome && preparedLimit(prepared, result.review, bound.project, built?.reviewOnly);
      if (limit) return { ...prepared, ...limit, project:bound.project, operation, scope, ...reviewDetails(built),
        affected:await affectedScope(core, {scope, project:bound.project, review:result.review}) };
      if (!['ready', 'partial'].includes(prepared.status) || !result.handle || typeof result.review?.reviewDigest !== 'string') {
        const reason = result.code === 'AUTHORITY_DENIED'
          ? ['Core blocked this request under the current organization policy.', prepared.reason].filter(Boolean).join(' ')
          : prepared.reason ?? 'Core did not prepare an applicable Enterprise change.';
        return { ...prepared, reason, ...reviewDetails(built), ...groups };
      }
      if (began !== generation) return replacedInputs();
      const held = {session,review:result.review,id:randomUUID(),project:bound.project,directory,handle:result.handle,
        digest:result.review.reviewDigest,source:managed.source,request,controls:heldControls(controls),staging,scope,recheck:built?.recheck,partial:prepared.status === 'partial',
        selection,recoveryRecord:interrupted?.record,removedId:recovery && operation === 'remove' ? managementId : undefined,
        ...(eligibleHome && { home: homeChange })};
      if (eligibleHome) {
        const problem = await homes.issue(held);
        if (problem) return { ...prepared, ...problem };
        if (began !== generation) return replacedInputs();
      }
      review = held;
      staging = undefined;
      return {...prepared,id:review.id,project:bound.project,source:review.source,sourceOrigin:'configured-github',operation,scope,...reviewDetails(built),
        ...(eligibleHome && { home: { path: homeChange.path, direction: homeChange.direction, name: homeChange.name } }),
        affected:await affectedScope(core, {scope, project:bound.project, review:result.review}), ...groups};
    } catch (error) {
      return operationRefusal(error);
    } finally {
      await cleanup(staging);
      if (homeChange?.lock) homeChange.lock.busy = false;
      lock.busy = false;
    }
  }

  async function cancel(binding) {
    if (lock.busy || !reviewMatches(review, binding)) return unavailable('Choose a current Core review to cancel.');
    await drop();
    return { status:'cancelled' };
  }

  async function preview({ items, clients, scope = 'project', options = {}, rendered = false }) {
    if (status().status !== 'configured') return status();
    let staging;
    try {
      const [{api:core}, {api:contracts}, {api:harness}, {api:reader}] = await load();
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason ?? 'The project folder is unavailable.');
      if (clients.some(client => selectedClientTarget(harness, client)?.surface !== 'cli')) return unavailable('Choose published Core CLI targets.');
      const managed = await readPolicy();
      if (managed.status !== 'ready' || typeof managed.text !== 'string') return unavailable('Read the managed organization policy before previewing changes.');
      const source = await catalog();
      if (!source) return unavailable('Start the host with prepared Catalog inputs.');
      const catalogModules = operationModules(loadPublic, consumer, reader);
      const organization = JSON.parse(managed.text);
      const admit = async ({ client, parts }) => {
        if (parts.plan.status !== 'ok') return { status:'unavailable' };
        const target = selectedClientTarget(harness, client);
        const refused = unpermittedItems(source, parts, managed.selection, target.id, options);
        const own = options.folder ? ownContentDenials(organization, { plan:parts.plan, contents:planContents(reader, parts) }) : [];
        const result = await contracts.previewAdmission({ organization, request:{ plan:parts.plan, profiles:parts.profiles,
          contents:parts.contents, files:[], schema:'urn:aihq:core:plan-request:0.1.0', mode:'enterprise', scope,
          target:{ project:bound.project, client:target } } });
        return result.status === 'ok' ? { status:'ok', admitted:result.value.admitted && !refused.length && !own.length, denials:[...result.value.denials ?? [], ...own,
          ...refused.map(item => ({ code:'AUTHORITY_DENIED', item, message:'No permit for this item and CLI.' }))] }
          : { status:result.status, problems:result.problems };
      };
      const shared = { source, items, project:bound.project, scope, options };
      if (!rendered) return { ...await previewProjectOperation(catalogModules, { ...shared, clients, admit }),
        project:bound.project, policy:managed.source };
      staging = await mkdtemp(join(tmpdir(), 'aih-workbench-enterprise-'));
      return { ...await renderedClients(catalogModules, { ...shared, clients, prepared:sourceConsumer, staging }), policy:managed.source };
    } catch (error) {
      return operationRefusal(error);
    } finally { await cleanup(staging); }
  }

  async function inventory(scope) {
    if (status().status !== 'configured') return status();
    try {
      const [{api:core}, {api:contracts}] = await load();
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason);
      const managed = await readPolicy();
      if (managed?.status !== 'ready') return unavailable('Read the managed organization policy before checking installed ownership.');
      const inventory = await projectInventory(core, bound.project, scope);
      return { ...(recoveryRecords ? await recoveryRecords.describe(inventory, 'enterprise') : inventory), source:managed.source };
    } catch { return unavailable('Installed ownership or the managed policy could not be read.'); }
  }

  async function observeNative({ binding, client, source }) {
    if (lock.busy || status().status !== 'configured' || binding !== project) return unavailable('Confirm the configured project before observing a client.');
    lock.busy = true;
    try {
      const [{api:core}, {api:contracts}, {api:harness}] = await load();
      const target = selectedClientTarget(harness, client);
      if (target?.surface !== 'cli') return unavailable('Choose a published Core CLI target.');
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason);
      const managed = await readPolicy();
      if (managed?.status !== 'ready' || !source || sourceIdentity(source) !== sourceIdentity(managed.source) ||
          !managed.selection.clients.includes(target.id)) return unavailable('Refresh the current managed policy and choose a permitted CLI.');
      return await projectNativeObservation({ consumer, core, harness, inventoryProject:bound.project, client:target.id });
    } catch { return unavailable('Core could not observe this client in the confirmed project.'); }
    finally { lock.busy = false; }
  }

  async function confirmHome({ id, reviewDigest, session, homeAllowed, ...input }) {
    if (lock.busy || !reviewMatches(review, { id, reviewDigest, session })) return unavailable('Choose a current Core review to confirm.');
    return homes.confirm(review, input, homeAllowed);
  }

  async function apply({id, reviewDigest, session, confirmed, allowPartial, inputs, privateInputs, homeConfirmation, homeAllowed}) {
    if (lock.busy) return unavailable('A different Enterprise project operation is in progress.');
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
    lock.busy = true;
    if (homeLock) homeLock.busy = true;
    if (ordinaryInputsChanged(selected.request, inputs)) {
      await cleanup(selected.staging);
      if (homeLock) homeLock.busy = false;
      lock.busy = false;
      return staleInputs();
    }
    try {
      const [{api:core}, {api:contracts}] = await load();
      const bound = await check(core, contracts);
      if (bound.status !== 'ok' || bound.project !== selected.project) return unavailable('The reviewed project folder changed. Prepare again.');
      const directory = await stat(bound.project, {bigint:true});
      if (directory.dev !== selected.directory.dev || directory.ino !== selected.directory.ino) {
        return unavailable('The reviewed project folder was replaced. Prepare again.');
      }
      const managed = await readPolicy().catch(() => null);
      if (managed?.status !== 'ready' || !managed.source || sourceIdentity(managed.source) !== sourceIdentity(selected.source) ||
        managed.text !== await readFile(selected.controls.organization.path, 'utf8')) {
        return stale('The managed organization revision changed or could not be read. Prepare again.');
      }
      if (selected.recheck && !await selected.recheck()) {
        return { status:'rejected', reason:'The reviewed folder content changed. Prepare again.', diagnostics:[{ code:'REVIEW_STALE', changed:'source' }] };
      }
      const limit = selected.home ? await homes.refusal(core, contracts, selected, homeAllowed) : applyRefusal(selected.review, selected.project);
      if (limit) return limit;
      const record = selected.recoveryRecord ?? (selected.selection && !Object.keys(privateInputs ?? {}).length && await recoveryRecords?.begin(core,
        bound.project, directory, [...new Set(selected.review.steps.map(step => step.managementId).filter(Boolean))], selected.selection).catch(() => undefined));
      if (selected.removedId) await recoveryRecords?.stageRemoval(record, selected.removedId);
      const result = await core.apply(selected.handle, {approved:true,origin:'interactive',reviewDigest,
        ...(selected.partial && {allowPartial:true})}, {...selected.controls, ...(privateInputs && {privateInputs})});
      const outcome = {...reviewOutcome(result), source:managed.source, sourceOrigin:'configured-github', scope:selected.scope};
      if (result.completion === 'complete' && selected.removedId) await recoveryRecords?.removed(record, selected.removedId).catch(() => {});
      else if (result.completion === 'complete' || result.completion === 'rejected' && !selected.recoveryRecord) await recoveryRecords?.end(record).catch(() => {});
      else if (result.completion === 'incomplete' && !selected.removedId) await recoveryRecords?.noteRun(record, result.runId).catch(() => {});
      if (result.completion !== 'complete' || !(selected.request?.plan || selected.request?.changes)) return outcome;
      const verification = await core.checkFiles(selected.request, {...(selected.controls.catalog && {catalog:selected.controls.catalog}),
        ...(privateInputs && {privateInputs})}).catch(() => null);
      return {...outcome, fileState:verification?.fileState, diagnostics:verification?.diagnostics ?? outcome.diagnostics};
    } catch {
      return unavailable('Core could not complete this Enterprise change. Check project files before preparing again.');
    } finally {
      await cleanup(selected.staging);
      if (homeLock) homeLock.busy = false;
      lock.busy = false;
    }
  }

  // Core's own inventory document, for previews that include installed context.
  async function installed() {
    if (status().status !== 'configured') return null;
    try {
      const [{api:core}, {api:contracts}] = await load();
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return null;
      const result = await core.list({target:{project:bound.project},scope:'project'});
      return result.status === 'ok' ? { project:bound.project, inventory:result } : null;
    } catch { return null; }
  }

  async function impact() {
    if (status().status !== 'configured') return status();
    try {
      const [{api:core}, {api:contracts}, {api:harness}] = await load();
      const bound = await check(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason ?? 'The project folder is unavailable.');
      const managed = await readPolicy();
      if (managed.status !== 'ready') return unavailable('The managed organization policy is unavailable.');
      const installed = await core.list({target:{project:bound.project},scope:'project'});
      if (installed.status !== 'ok') return unavailable('Core could not read the project inventory.');
      const organization = JSON.parse(managed.text);
      const source = await catalog();
      const entries = [];
      for (const record of installed.entries) {
        const itemIds = record.items?.length ? record.items : [null];
        const clients = record.clis?.length ? record.clis : [null];
        for (const itemId of itemIds) for (const client of clients) {
          const row = {itemId,client,managementId:record.managementId,status:'unknown'};
          entries.push(row);
          const matches = source?.catalog.items.filter(entry => entry.id === itemId);
          if (matches?.length !== 1) continue;
          const [item] = matches;
          const framework = source?.catalog.frameworks.find(entry => entry.id === item?.framework);
          const target = client && selectedClientTarget(harness, client);
          if (!item || !framework || target?.surface !== 'cli') continue;
          row.id = framework.sha256 + '/' + itemId;
          const { requestParts } = source.prepareSelection([{id:row.id,itemId}],client);
          if (!requestParts) continue;
          const files = [...new Map(requestParts.plan.plan.filter(step => step.from)
            .map(({from:{sourceId,sourcePath,sha256}}) => [JSON.stringify([sourceId,sourcePath]),{sourceId,sourcePath,sha256}])).values()];
          const request = {...requestParts, plan:{...requestParts.plan,data:record.data}, files,
            schema:'urn:aihq:core:plan-request:0.1.0',mode:'enterprise',scope:'project',target:{project:bound.project,client:target,...(repository && {repository})}};
          const result = await contracts.previewAdmission({organization,request,installed});
          if (result.status !== 'ok') { row.diagnostics = result.problems; continue; }
          row.status = result.value.admitted ? 'allowed' : 'denied';
          row.denials = result.value.denials;
        }
      }
      return {status:'ready', observation:installed.observation, project:bound.project, source:managed.source, entries};
    } catch (error) {
      return unavailable(publicMessage(error, 'Core project ownership could not be read.'));
    }
  }

  return { status, prepare, preview, apply, cancel, confirmHome, inventory, observeNative, close, impact, installed };
}
