import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { projectInventory } from './project-review.mjs';

export const folderIdentity = (project, directory) => [project, String(directory.dev), String(directory.ino)].join('\n');
export const originalUnavailable = () => ({ status: 'unavailable', code: 'ORIGINAL_SELECTION_UNAVAILABLE',
  reason: 'Workbench could not verify the original selection. Open its original source and review that selection, or review removal of the files Core recorded.' });
export const noInterruption = () => ({ status: 'unavailable', reason: 'Core does not report an interrupted install for that selection in this project.' });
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
  const planned = new Set(request.plan?.plan.flatMap(stepItems));
  const staticMaterials = Boolean(request.plan?.data?.commit) && !request.contents.some(content => content.items.some(item =>
    planned.has(item.id) && Object.keys(item.requirements?.inputs ?? {}).length));
  return { kind: 'project', mode: request.mode, client, itemIds: items.map(item => item.id),
    ...(source && { source: { repository: source.repository, baseBranch: source.baseBranch, path: source.path, commitSha: source.commitSha, blobSha: source.blobSha } }),
    options: { copy: options.copy, acquire: options.acquire === true, ...(options.folder && {
      folder: { path: options.folder.path, ...(options.folder.items && { items: options.folder.items }) },
    }) }, ...(organizationFiles && { organizationFiles: true, leaveOut }),
    data: request.plan?.data, staticMaterials, identity: fingerprint({ document, files: files?.map(({ sourceId, sourcePath, sha256 }) => ({ sourceId, sourcePath, sha256 })) }) };
}

export function projectRecoveryMatches(record, candidate, entry, project, directory) {
  if (!candidate || record.folder !== folderIdentity(project, directory)) return false;
  const original = record.selection;
  if (original.identity !== candidate.identity || original.mode !== candidate.mode || original.client !== candidate.client) return false;
  if (candidate.organizationFiles) return Boolean(entry.change?.identity);
  // An unpinned plan can change its unseen material without changing the public receipt's selectors.
  const knownRun = record.runId && record.runId === entry.lastRun?.runId;
  return !entry.change && Boolean(knownRun || candidate.staticMaterials) && fingerprint(entry.data ?? null) === fingerprint(original.data ?? null);
}

export function interruptedClaim(inventory, managementId, client) {
  if (inventory.observation !== 'complete') return undefined;
  const entry = inventory.entries?.find(row => row.managementId === managementId && row.installState === 'interrupted');
  if (!entry) return undefined;
  if (entry.claims?.some(claim => claim.project === inventory.project && claim.cli === client)) return { entry, selector: { managementId, clis: [client] } };
  if (entry.change && !entry.clis?.length && !entry.claims?.some(claim => claim.project !== inventory.project || claim.cli !== null)) return { entry, selector: { managementId } };
}

export async function catalogClaimMatches(core, request, controls, review, entry) {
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
  if (!entry.members?.length || entry.members.some(member => member.state !== 'matching' || typeof member.path !== 'string')) return false;
  const checked = await core.checkFiles(request, { catalog: controls.catalog }).catch(() => null);
  if (checked?.status !== 'ok') return false;
  return entry.members.every(member => {
    const targets = checked.targets.filter(row => row.target?.root === 'project' && row.managementIds.includes(entry.managementId) &&
      pathKey(project, row.target.path) === pathKey(project, member.path));
    return targets.length > 0 && targets.every(row => row.outcome === 'match');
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
        const record = recoveries && Object.hasOwn(recoveries, entry.managementId) ? recoveries[entry.managementId] : undefined;
        const selection = record?.selection;
        const canFinish = inventory.observation === 'complete' && (selection?.kind === 'authored' && mode === 'vibe'
          ? selection.identities[entry.managementId] === entry.change?.identity
          : selection?.kind === 'project' && selection.mode === mode &&
            (selection.organizationFiles || selection.staticMaterials && fingerprint(entry.data ?? null) === fingerprint(selection.data) ||
              record.runId && record.runId === entry.lastRun?.runId) && Boolean(interruptedClaim(inventory, entry.managementId, selection.client)));
        return { ...entry, recovery: canFinish ? { canFinish: true } : { canFinish: false, reason: originalUnavailable().reason } };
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
    async removed(record, managementId) {
      if (!record) return;
      await store.update(binding, state => {
        const latest = state.recoveries[managementId];
        if (latest?.id !== record.id) return state;
        const removed = [...new Set([...(latest.removed ?? []), managementId])];
        delete state.recoveries[managementId];
        for (const id of latest.ids) {
          if (state.recoveries[id]?.id === record.id) state.recoveries[id] = { ...latest, removed };
        }
        return state;
      });
    },
  };
}
