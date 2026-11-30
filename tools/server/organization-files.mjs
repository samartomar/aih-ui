// The organization's supporting files are one set the published policy defines. Core holds that set as a named group, so
// leaving a file out is a reviewed change of the group and not a file that silently stays. Everything here is derived from
// the policy and from Core's own inventory; the browser only names files to leave out.
import { createHash } from 'node:crypto';
import { organizationFileChange } from './enterprise-core-policy.mjs';
import { projectInventory } from './project-review.mjs';

export const ORGANIZATION_GROUP = 'organization-files';
const PREFIX = 'organization-file-';
const refuse = (reason, extra) => Object.assign(Error(reason), { refusal: { status: 'unavailable', reason, ...extra } });

export const fileManagementId = (name, prefix = PREFIX) =>
  prefix + createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 24);

/** The names a request leaves out, or null when the browser sent anything else. */
export const readLeaveOut = value => value === undefined ? [] : Array.isArray(value) && value.length <= 16 &&
  value.every(name => typeof name === 'string' && name.length <= 80) && new Set(value).size === value.length ? value : null;

/**
 * The set this request states. `files` are the policy's files for this client. A file stays unless the policy lets members
 * leave it out. An organization file installed here that the policy no longer lists for this client is not part of the
 * set this host can state, so the group is left as it is and nothing of it is removed.
 */
export async function organizationSet(core, { project, files, leaveOut }) {
  const unknown = leaveOut.find(name => !files.some(file => file.name === name && file.allowRemoval === true));
  if (unknown !== undefined) throw refuse('The organization policy does not let members leave this file out.', { code: 'AUTHORITY_DENIED' });
  const kept = files.filter(file => !leaveOut.includes(file.name));
  if (!kept.length) throw refuse('Keep at least one organization file.');
  const inventory = await projectInventory(core, project);
  if (inventory.status !== 'ready') throw refuse('Core could not read which organization files are installed.');
  const installed = new Set(inventory.entries.filter(entry => entry.change && entry.managementId.startsWith(PREFIX)).map(entry => entry.managementId));
  const listed = new Set(files.map(file => fileManagementId(file.name)));
  const earlier = [...installed].some(id => !listed.has(id));
  if (earlier && leaveOut.length) {
    throw refuse('An organization file that this policy does not list for this CLI is installed here. Files can be left out once it is gone.');
  }
  const row = name => ({ name, managementId: fileManagementId(name), installed: installed.has(fileManagementId(name)) });
  return { kept, stated: !earlier, group: { id: ORGANIZATION_GROUP, members: kept.map(file => row(file.name)), leftOut: leaveOut.map(row) } };
}

export const organizationRequest = ({ kept, stated, group }) => ({
  changes: kept.map(({ name, text }) => ({ managementId: fileManagementId(name), change: organizationFileChange(name), inputs: { name, text }, requires: [] })),
  ...(stated && { groups: [{ id: group.id, members: group.members.map(row => row.managementId) }] }),
});

/**
 * Core admits each change a group request states, so the removal of a member the request leaves out is asked for on its
 * own first: under this policy, with Core's own answer for every file. Its handle is not kept. Null when all may go.
 */
export async function leftOutRefusal(core, { common, group, controls }) {
  const ids = group.leftOut.filter(row => row.installed).map(row => row.managementId);
  if (!ids.length) return null;
  if (typeof core.prepareRemoval !== 'function') return { status: 'unavailable', reason: 'Core does not publish removal preparation.' };
  const result = await core.prepareRemoval({ ...common, removals: ids.map(managementId => ({ managementId })) }, controls);
  const entries = result.entries ?? [];
  for (const row of group.leftOut) {
    const entry = entries.find(value => value.managementId === row.managementId);
    if (entry) row.members = (entry.members ?? []).map(({ path, action, reason }) => ({ path, action, ...(reason && { reason }) }));
  }
  const permitted = result.status === 'ok' && result.handle && ids.every(id =>
    entries.some(entry => entry.managementId === id && entry.disposition === 'prepared' && entry.status === 'ready'));
  if (permitted) return null;
  if (entries.some(entry => entry.disposition === 'retained')) {
    return { status: 'blocked', entries, reason: 'Core kept a file that another installed change still requires.', diagnostics: result.diagnostics ?? [] };
  }
  return { status: 'blocked', ...(result.code && { code: result.code }), entries,
    reason: result.reason ?? 'Core did not prepare the removal of every file you left out.', diagnostics: result.diagnostics ?? result.problems ?? [] };
}

/** Why this review is not the set that was asked for, or null. Only a file left out here may be removed by it. */
export function groupReviewProblem(review, { kept, group }) {
  const steps = review?.steps ?? [];
  const keptIds = new Set(kept.map(file => fileManagementId(file.name)));
  const out = group.leftOut.filter(row => row.installed).map(row => row.managementId);
  const removing = steps.filter(step => step.op === 'file.remove' || step.op === 'remove' || !keptIds.has(step.managementId));
  if (removing.some(step => !out.includes(step.managementId))) return 'Core’s review removes a file you did not leave out. Nothing was prepared.';
  if (out.some(id => !removing.some(step => step.managementId === id))) {
    return 'Core does not hold every file you left out as part of this set yet. Apply the whole set once, then leave a file out.';
  }
  return null;
}
