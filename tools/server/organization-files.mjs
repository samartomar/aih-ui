// The organization's supporting files are sets the published policy defines: the files it lists for the same CLIs. Core holds
// each set as a named group, so leaving a file out is a reviewed change of a group and not a file that silently stays.
// Everything here is derived from the policy and from Core's own inventory; the browser only names files to leave out.
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { organizationFileChange, personalFileChange } from './enterprise-core-policy.mjs';
import { removalPermitted, sameName } from './organization-file-rules.mjs';
import { projectInventory } from './project-review.mjs';

export const ORGANIZATION_GROUP = 'organization-files';
const PREFIX = 'organization-file-';
const FOLDER = 'workbench-organization';
const refuse = (reason, extra) => Object.assign(Error(reason), { refusal: { status: 'unavailable', reason, ...extra } });

export const fileManagementId = (name, prefix = PREFIX) =>
  prefix + createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 24);

/** The names a request leaves out, or null when the browser sent anything else. */
export const readLeaveOut = value => value === undefined ? [] : Array.isArray(value) && value.length <= 16 &&
  value.every(name => typeof name === 'string' && name.length <= 80) && new Set(value).size === value.length ? value : null;

// One group for each list of CLIs. Every CLI that states a group is offered all of its files, so stating this CLI's groups
// never drops a file that only another CLI's member sees.
const clientsOf = (name, policyFiles) => [...new Set(policyFiles.filter(file => sameName(file.name, name)).flatMap(file => file.clients ?? []))].sort();
// A CLI id may hold every character a group id may, so no separator is safe: the id is a digest of the list itself.
export const groupIdOf = clients => ORGANIZATION_GROUP + '-' + createHash('sha256').update(JSON.stringify(clients)).digest('hex').slice(0, 24);

export async function organizationRemovalSelector(contracts, document, policyFiles, client, entry) {
  if (!entry.managementId.startsWith(PREFIX)) return undefined;
  const rows = (policyFiles ?? []).filter(file => typeof file.name === 'string' && fileManagementId(file.name) === entry.managementId);
  const file = rows.find(row => row.clients?.includes(client));
  const denied = () => refuse('The organization policy does not let members remove this supporting file for every CLI.', { code: 'AUTHORITY_DENIED' });
  if (!file || !rows.every(row => row.allowRemoval === true) ||
      !await removalPermitted(contracts, document, file.name, { changeFor: organizationFileChange, personal: personalFileChange })) throw denied();
  const identity = await contracts.deriveChangeIdentity({ change: organizationFileChange(file.name) });
  if (identity?.status !== 'ok' || entry.change?.identity !== identity.changeIdentity) throw denied();
  return { managementId: entry.managementId };
}

/**
 * The sets this request states. `policyFiles` is every file row of the policy, `files` the rows of this client. A file is
 * one file in the project whichever CLI asks, so leaving it out needs the permission of every rule about its name.
 */
export async function organizationSet(core, { contracts, document, project, policyFiles, files, leaveOut }) {
  for (const name of leaveOut) {
    const rows = policyFiles.filter(file => sameName(file.name, name));
    const permitted = files.some(file => file.name === name) && rows.every(file => file.allowRemoval === true) &&
      await removalPermitted(contracts, document, name, { changeFor: organizationFileChange, personal: personalFileChange });
    if (!permitted) throw refuse('The organization policy does not let members leave this file out.', { code: 'AUTHORITY_DENIED' });
  }
  const kept = files.filter(file => !leaveOut.includes(file.name));
  if (!kept.length) throw refuse('Keep at least one organization file.');
  const inventory = await projectInventory(core, project);
  if (inventory.status !== 'ready') throw refuse('Core could not read which organization files are installed.');
  const entries = new Map(inventory.entries.filter(entry => entry.managementId.startsWith(PREFIX)).map(entry => [entry.managementId, entry]));
  const row = async name => ({ name, managementId: fileManagementId(name), clients: clientsOf(name, policyFiles), group: groupIdOf(clientsOf(name, policyFiles)), installed: entries.has(fileManagementId(name)),
    onDisk: await lstat(join(project, FOLDER, name)).then(() => true, () => false) });
  const members = await Promise.all(kept.map(file => row(file.name))), leftOut = await Promise.all(leaveOut.map(row));
  const listed = new Set([...members, ...leftOut].map(entry => entry.managementId));
  // Core shows no step for a claim that owns no content, so stating a set without it would release it unseen.
  const unseen = [...entries.values()].some(entry => !listed.has(entry.managementId) && (!entry.change || !entry.members?.length));
  const unowned = leftOut.find(entry => entry.installed && (!entries.get(entry.managementId).change || !entries.get(entry.managementId).members?.length));
  if (unowned) throw refuse('Core holds a claim on ' + unowned.name + ' but none of its content, so there is nothing to leave out. The file stays as it is.');
  const set = { kept, stated: !unseen, members, leftOut };
  if (unseen) set.note = EARLIER;
  if (unseen && leaveOut.length) throw refuse(EARLIER_LEAVE_OUT);
  return set;
}

const EARLIER = 'A file this revision does not list for this CLI is still installed here from an earlier set. The sets were not stated to Core, so nothing is removed.';
const EARLIER_LEAVE_OUT = 'An installed file that this revision does not list for this CLI belongs to the same set, so no file of it can be left out here. Ask your organization to list that file for this CLI again.';

/** The change request for a set. Without `groups` Core leaves every group as it is. */
export function organizationRequest({ kept, stated, members, leftOut }) {
  const groups = new Map([...members, ...leftOut].map(row => [row.group, []]));
  for (const row of members) groups.get(row.group).push(row.managementId);
  return {
    changes: kept.map(({ name, text }) => ({ managementId: fileManagementId(name), change: organizationFileChange(name), inputs: { name, text }, requires: [] })),
    ...(stated && { groups: [...groups].map(([id, ids]) => ({ id, members: ids })) }),
  };
}

/** The same set with no group stated: what is asked when Core would remove a file nobody left out. */
export const unstatedSet = set => ({ ...set, stated: false, note: EARLIER });

/** What was stated to Core, for the review. A set that was not stated says why instead. */
export function statedGroups({ stated, note, members, leftOut }) {
  if (!stated) return { groupNote: note };
  return { groups: [...new Set([...members, ...leftOut].map(row => row.group))].map(id => ({ id, clients: [...members, ...leftOut].find(row => row.group === id).clients,
    members: members.filter(row => row.group === id), leftOut: leftOut.filter(row => row.group === id) })) };
}

/**
 * Core admits each change a group request states, so the removal of a member the request leaves out is asked for on its
 * own first: under this policy, with Core's own answer for every file. Its handle is not kept. Null when all may go.
 */
export async function leftOutRefusal(core, { common, leftOut, controls }) {
  const ids = leftOut.filter(row => row.installed).map(row => row.managementId);
  if (!ids.length) return null;
  if (typeof core.prepareRemoval !== 'function') return { status: 'unavailable', reason: 'Core does not publish removal preparation.' };
  const result = await core.prepareRemoval({ ...common, removals: ids.map(managementId => ({ managementId })) }, controls);
  const entries = result.entries ?? [];
  const permitted = result.status === 'ok' && result.handle && ids.every(id =>
    entries.some(entry => entry.managementId === id && entry.disposition === 'prepared' && entry.status === 'ready'));
  if (permitted) return null;
  if (entries.some(entry => entry.disposition === 'retained')) {
    return { status: 'blocked', entries, reason: 'Core kept a file that another installed change still requires.', diagnostics: result.diagnostics ?? [] };
  }
  return { status: 'blocked', ...(result.code && { code: result.code }), entries,
    reason: result.reason ?? 'Core did not prepare the removal of every file you left out.', diagnostics: result.diagnostics ?? result.problems ?? [] };
}

/** How this review differs from the set that was asked for, or null. Only a file left out here may be removed by it. */
export function groupReviewProblem(review, { kept, leftOut }) {
  const steps = review?.steps ?? [];
  const keptIds = new Set(kept.map(file => fileManagementId(file.name)));
  const out = leftOut.filter(row => row.installed).map(row => row.managementId);
  const removing = steps.filter(step => step.effect === 'remove-file' || step.op === 'file.remove' || step.op === 'remove' || !keptIds.has(step.managementId));
  if (removing.some(step => !out.includes(step.managementId))) {
    return { kind: 'other', reason: out.length ? EARLIER_LEAVE_OUT : 'Core’s review removes a file you did not leave out. Nothing was prepared.' };
  }
  if (out.some(id => !removing.some(step => step.managementId === id))) {
    // Core keeps every set a claim was ever stated in, and its inventory does not tell which. A set that is no longer stated
    // holds its files for good, so only a file that was never in a set is helped by stating the whole set once.
    return { kind: 'missing', reason: 'Core keeps a file you left out. If it was placed before these files were kept as a set, apply the whole set once and try again. ' +
      'If it is still refused, an earlier set with another list of CLIs names it. Nothing you can do here leaves it out, and it stays.' };
  }
  return null;
}
