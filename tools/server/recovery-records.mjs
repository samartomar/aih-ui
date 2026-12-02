import { createHash, randomUUID } from 'node:crypto';
import { projectInventory } from './project-review.mjs';

export const folderIdentity = (project, directory) => [project, String(directory.dev), String(directory.ino)].join('\n');
export const originalUnavailable = () => ({ status: 'unavailable', code: 'ORIGINAL_SELECTION_UNAVAILABLE',
  reason: 'Workbench could not verify the original selection. Open its original source and review that selection, or review removal of the files Core recorded.' });
export const noInterruption = () => ({ status: 'unavailable', reason: 'Core does not report an interrupted install for that selection in this project.' });

const canonical = (key, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
const fingerprint = value => createHash('sha256').update(JSON.stringify(value, canonical)).digest('hex');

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

export function projectRecoveryMatches(record, candidate, entry, project, directory) {
  if (!candidate || record.folder !== folderIdentity(project, directory)) return false;
  const original = record.selection;
  if (original.identity !== candidate.identity || original.mode !== candidate.mode || original.client !== candidate.client) return false;
  return candidate.organizationFiles ? Boolean(entry.change?.identity) : !entry.change && fingerprint(entry.data ?? null) === fingerprint(original.data ?? null);
}

export function interruptedClaim(inventory, managementId, client) {
  if (inventory.observation !== 'complete') return undefined;
  const entry = inventory.entries?.find(row => row.managementId === managementId && row.installState === 'interrupted');
  if (!entry) return undefined;
  if (entry.claims?.some(claim => claim.project === inventory.project && claim.cli === client)) return { entry, selector: { managementId, clis: [client] } };
  if (entry.change && !entry.clis?.length && !entry.claims?.some(claim => claim.project !== inventory.project || claim.cli !== null)) return { entry, selector: { managementId } };
}

// This is a pointer to inputs Workbench can read again. Core alone records ownership and what ran.
export function createRecoveryRecords(store, binding) {
  return {
    async get(managementId) {
      const { recoveries } = await store.project(binding);
      return Object.hasOwn(recoveries, managementId) ? recoveries[managementId] : undefined;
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
  };
}
