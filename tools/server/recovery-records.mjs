import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { projectInventory } from './project-review.mjs';

export const folderIdentity = (project, directory) => [project, String(directory.dev), String(directory.ino)].join('\n');
export const originalUnavailable = () => ({ status: 'unavailable', code: 'ORIGINAL_SELECTION_UNAVAILABLE',
  reason: 'Workbench could not verify the original selection. Open its original source and review that selection, or review removal of the files Core recorded.' });
export const noInterruption = () => ({ status: 'unavailable', reason: 'Core does not report an interrupted install for that selection in this project.' });
export const removalUnconfirmed = () => ({ status: 'blocked', code: 'RECOVERY_REMOVAL_UNCONFIRMED',
  reason: 'Core still shows a claim you approved for removal. Review its removal again before finishing this selection.' });
export const separatedSelection = (ids, review) => ({ status: 'blocked', code: 'RECOVERY_REQUIRES_REMOVED_ITEM',
  reason: 'The original selection still requires a change you removed. Core cannot finish this review without including it.',
  diagnostics: ids.map(id => ({ path: id, message: 'Left out after removal' })),
  entries: ids.map(managementId => ({ managementId, disposition: 'left out after removal' })), ...(review && { review }) });

const canonical = (key, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
const fingerprint = value => createHash('sha256').update(JSON.stringify(value, canonical)).digest('hex');
const unique = (values = []) => [...new Set(values)].sort();
const stepItems = step => [step.item, ...(step.items ?? [])].filter(Boolean);
const pathKey = (root, value) => process.platform === 'win32' ? resolve(root, value).toLowerCase() : resolve(root, value);

// Save a selector and proof of the request it produced. Local material and browser values stay at the source.
export function projectRecoverySelection({ request, operation, client, items, options, source, organizationFiles, leaveOut,
  privateInputs, resolutions }) {
  if (operation !== 'install' || request?.scope !== 'project' || Object.keys(request.inputs ?? {}).length ||
      Object.keys(privateInputs ?? {}).length || resolutions?.length || options.recipe || options.instructions || options.names ||
      !request.plan && !organizationFiles) return undefined;
  const { files, ...document } = request;
  return { kind: 'project', mode: request.mode, client, itemIds: items.map(item => item.id),
    ...(source && { source: { repository: source.repository, baseBranch: source.baseBranch, path: source.path, commitSha: source.commitSha, blobSha: source.blobSha } }),
    options: { copy: options.copy, acquire: options.acquire === true, ...(options.folder && {
      folder: { path: options.folder.path, ...(options.folder.items && { items: options.folder.items }) },
    }) }, ...(organizationFiles && { organizationFiles: true, leaveOut }),
    data: request.plan?.data, identity: fingerprint({ document, files: files?.map(({ sourceId, sourcePath, sha256 }) => ({ sourceId, sourcePath, sha256 })) }) };
}

export const knownRecoveryRun = (record, entry) => Boolean(record?.runId && record.runId === entry.lastRun?.runId);
const catalogReceiptMatches = (record, entry) => !entry.change && knownRecoveryRun(record, entry) &&
  fingerprint(entry.data ?? null) === fingerprint(record.selection.data ?? null);

export function projectRecoveryMatches(record, candidate, entry, project, directory) {
  if (!candidate || record.folder !== folderIdentity(project, directory)) return false;
  const original = record.selection;
  if (original.identity !== candidate.identity || original.mode !== candidate.mode || original.client !== candidate.client) return false;
  if (candidate.organizationFiles) return Boolean(entry.change?.identity) && knownRecoveryRun(record, entry);
  // Public inventory can repeat a caller's declared Catalog pin. It has no full plan identity for a run that stopped without a result.
  return catalogReceiptMatches(record, entry);
}

export function reconcileRecoveryRemovals(record, inventory) {
  const pending = record?.pendingRemovals;
  if (!pending?.length) return record;
  if (inventory.observation !== 'complete') return undefined;
  for (const id of pending) {
    const entry = inventory.entries.find(row => row.managementId === id);
    if (!entry) continue;
    const { selection } = record;
    if (selection.kind !== 'project' || selection.organizationFiles || !Array.isArray(entry.claims) ||
        entry.claims.some(claim => claim.project === inventory.project && claim.cli === selection.client)) return undefined;
  }
  return { ...record, removed: [...new Set([...(record.removed ?? []), ...pending])] };
}

// A change identity omits the request's inputs, dependencies and groups. Interrupted siblings must belong to this run.
export function changeRecoverySetMatches(record, inventory) {
  const { selection } = record;
  return record.ids.filter(id => !record.removed?.includes(id)).every(id => {
    const entry = inventory.entries.find(row => row.managementId === id);
    if (!entry?.change?.identity || (selection.kind === 'authored' && entry.change.identity !== selection.identities[id])) return false;
    return entry.installState === 'interrupted' && knownRecoveryRun(record, entry) ||
      entry.installState === 'complete' && !selection.organizationFiles && !selection.grouped;
  });
}

export function changeRecoveryReviewMatches(record, inventory, review) {
  if (!review) return true; // Core's refusal is shown as it came back.
  return review.steps.every(step => {
    if (!record.ids.includes(step.managementId) || record.removed?.includes(step.managementId)) return false;
    const entry = inventory.entries.find(row => row.managementId === step.managementId);
    return entry?.installState !== 'complete' || ['already-satisfied', 'unchanged'].includes(step.effect);
  });
}

export function interruptedClaim(inventory, managementId, client) {
  if (inventory.observation !== 'complete') return undefined;
  const entry = inventory.entries?.find(row => row.managementId === managementId && row.installState === 'interrupted');
  if (!entry) return undefined;
  if (entry.claims?.some(claim => claim.project === inventory.project && claim.cli === client)) return { entry, selector: { managementId, clis: [client] } };
  if (entry.change && !entry.clis?.length && !entry.claims?.some(claim => claim.project !== inventory.project || claim.cli !== null)) return { entry, selector: { managementId } };
}

export async function catalogClaimMatches(core, request, controls, review, entry, record) {
  if (!catalogReceiptMatches(record, entry)) return false;
  const steps = review?.steps?.filter(step => step.managementId === entry.managementId) ?? [];
  if (!steps.length || fingerprint(unique(steps.flatMap(stepItems))) !== fingerprint(unique(entry.items)) ||
      fingerprint(review.origin ?? null) !== fingerprint(entry.origin ?? null)) return false;
  const project = request.target.project;
  const clis = unique(steps.flatMap(step => step.clis ?? []));
  if (!clis.length || fingerprint(clis) !== fingerprint(unique(entry.clis)) ||
      fingerprint(clis) !== fingerprint(unique(entry.claims?.filter(claim => claim.project === project).map(claim => claim.cli))) ||
      entry.claims?.some(claim => claim.project !== project) ||
      entry.catalog != null && entry.catalog !== controls.catalog?.version ||
      entry.profiles && fingerprint(entry.profiles) !== fingerprint(request.plan.profiles ?? [])) return false;
  if (!Array.isArray(entry.members)) return false;
  if (!entry.members.length) return true;
  if (entry.members.some(member => !['matching', 'missing'].includes(member.state) || typeof member.path !== 'string')) return false;
  const checked = await core.checkFiles(request, { catalog: controls.catalog }).catch(() => null);
  if (checked?.status !== 'ok') return false;
  return entry.members.every(member => {
    const targets = checked.targets.filter(row => row.target?.root === 'project' && row.managementIds.includes(entry.managementId) &&
      pathKey(project, row.target.path) === pathKey(project, member.path));
    return targets.length > 0 && targets.every(row => row.outcome === (member.state === 'missing' ? 'absent' : 'match'));
  });
}

export function catalogRemainder(record, review, items, options, request) {
  const removed = record.removed;
  const excluded = new Set((review?.steps ?? []).filter(step => removed.includes(step.managementId)).flatMap(stepItems));
  if (!excluded.size) return undefined;
  if (options.folder) {
    const selected = options.folder.items ?? request.contents[0]?.items.map(item => item.id) ?? [];
    const kept = selected.filter(id => !excluded.has(id));
    return kept.length && kept.length < selected.length ? { items, options: { ...options, folder: { ...options.folder, items: kept } } } : undefined;
  }
  const kept = items.filter(item => !excluded.has(item.itemId));
  return kept.length && kept.length < items.length ? { items: kept, options } : undefined;
}

export function reviewedRemainder(record, review, managementId) {
  const ids = review?.steps?.map(step => step.managementId) ?? [];
  return ids.includes(managementId) && ids.every(id => record.ids.includes(id) && !record.removed.includes(id));
}

// This is a pointer to inputs Workbench can read again. Core alone records ownership and what ran.
export function createRecoveryRecords(store, binding) {
  return {
    async get(managementId) {
      const { recoveries } = await store.project(binding);
      return Object.hasOwn(recoveries, managementId) ? recoveries[managementId] : undefined;
    },
    async describe(inventory, mode) {
      if (inventory.status !== 'ready' || inventory.scope !== 'project') return inventory;
      const recoveries = (await store.project(binding).catch(() => null))?.recoveries;
      const entries = inventory.entries.map(entry => {
        if (entry.installState !== 'interrupted') return entry;
        const stored = recoveries && Object.hasOwn(recoveries, entry.managementId) ? recoveries[entry.managementId] : undefined;
        const record = reconcileRecoveryRemovals(stored, inventory);
        const selection = record?.selection;
        const canFinish = inventory.observation === 'complete' && (selection?.kind === 'authored' && mode === 'vibe'
          ? knownRecoveryRun(record, entry) && changeRecoverySetMatches(record, inventory)
          : selection?.kind === 'project' && selection.mode === mode &&
            (selection.organizationFiles ? knownRecoveryRun(record, entry) && changeRecoverySetMatches(record, inventory) : catalogReceiptMatches(record, entry)) &&
            Boolean(interruptedClaim(inventory, entry.managementId, selection.client)));
        if (canFinish) return { ...entry, recovery: { canFinish: true } };
        if (stored && !record) return { ...entry, recovery: { canFinish: false, reason: removalUnconfirmed().reason } };
        if (mode === 'enterprise' && entry.change && entry.managementId.startsWith('organization-file-')) {
          return { ...entry, recovery: { canFinish: false, reopen: 'preview', reason: 'Open Preview and verify to prepare the organization files again under the current policy.' } };
        }
        if (mode === 'vibe' && entry.change) {
          return { ...entry, recovery: { canFinish: false, reopen: 'preview', reason: 'Open the original source in Authored changes from your folder on Preview and verify, then review the exact selection again.' } };
        }
        if (entry.change) return { ...entry, recovery: { canFinish: false, reason: originalUnavailable().reason } };
        const folder = selection?.options?.folder;
        return { ...entry, recovery: { canFinish: false, reopen: folder ? 'preview' : 'content', reason: folder
          ? 'Open the original source folder on Preview and verify and prepare it again.'
          : 'Reopen the original source in Catalog and your files, then prepare the exact selection on Preview and verify.' } };
      });
      return { ...inventory, entries };
    },
    async begin(core, project, directory, ids, selection) {
      if (!store.persistent || !ids.length) return;
      const inventory = await projectInventory(core, project, 'project');
      if (inventory.status !== 'ready' || inventory.observation !== 'complete') return;
      if (inventory.entries.some(entry => ids.includes(entry.managementId) && entry.installState === 'interrupted')) return;
      const record = { id: randomUUID(), folder: folderIdentity(project, directory), ids, selection };
      await store.update(binding, state => {
        state.recoveries = { ...state.recoveries, ...Object.fromEntries(ids.map(id => [id, record])) };
        return state;
      });
      return record;
    },
    async end(record) {
      if (!record) return;
      await store.update(binding, state => {
        for (const id of record.ids) if (state.recoveries[id]?.id === record.id) delete state.recoveries[id];
        return state;
      });
    },
    async noteRun(record, runId) {
      if (!record || !runId) return;
      await store.update(binding, state => {
        for (const id of record.ids) {
          const latest = state.recoveries[id];
          if (latest?.id === record.id) state.recoveries[id] = { ...latest, runId };
        }
        return state;
      });
    },
    async stageRemoval(record, managementId) {
      if (!record) return;
      await store.update(binding, state => {
        const latest = state.recoveries[managementId];
        if (latest?.id !== record.id) throw Error('The interrupted selection changed before removal.');
        const pendingRemovals = [...new Set([...(latest.pendingRemovals ?? []), managementId])];
        for (const id of latest.ids) {
          if (state.recoveries[id]?.id === record.id) state.recoveries[id] = { ...latest, pendingRemovals };
        }
        return state;
      });
    },
    async removed(record, managementId) {
      if (!record) return;
      await store.update(binding, state => {
        const latest = state.recoveries[managementId];
        if (latest?.id !== record.id) return state;
        const removed = [...new Set([...(latest.removed ?? []), managementId])];
        const pendingRemovals = latest.pendingRemovals?.filter(id => id !== managementId) ?? [];
        delete state.recoveries[managementId];
        for (const id of latest.ids) {
          if (state.recoveries[id]?.id === record.id) state.recoveries[id] = { ...latest, removed, pendingRemovals };
        }
        return state;
      });
    },
  };
}
