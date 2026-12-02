// An administrator's review of what is installed in this host's configured project folder: who owns each effect and what
// removing it would restore or remove. It is a review only. The page names no folder and no change, the review is prepared in
// a service process that ends with its answer (tools/service/removal-review.mjs), and no id, digest or handle leaves it.
// Core names places and kinds, and does not record whether a change also ran a program. No file content is shown, and neither is another folder or the account's own setup.
import { stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { applyLimit } from './apply-guard.mjs';
import { projectLock } from './project-lock.mjs';
import { callServiceAsync } from './service-client.mjs';

const unavailable = reason => ({ status: 'unavailable', reason });
const text = (value, limit = 300) => typeof value === 'string' ? value.slice(0, limit) : undefined;
const list = value => Array.isArray(value) ? value : [];
const same = (a, b) => a.kind === b.kind && a.path === b.path && a.pointer === b.pointer;

/** The path inside the project folder, or null for anything outside it. */
function inside(project, path) {
  if (typeof path !== 'string') return null;
  const rest = relative(project, isAbsolute(path) ? path : `${project}/${path}`);
  return rest === '' || isAbsolute(rest) || rest.split(/[\\/]/)[0] === '..' ? null : rest.replaceAll('\\', '/').slice(0, 1000);
}

// Core lists these kinds one effect at a time. It lists the hooks of a file, and anything newer, together and without a name.
const SINGLE = new Set(['file', 'config-entry', 'text-block']);
// Several steps may name one file. What happens to the file is the strongest of them, whatever their order.
const STRONGEST = ['remove-file', 'conflict', 'replace-file', 'create-file'];

/**
 * What the page shows of the service process's answer. Every field is named here, so nothing else passes. `owned` is what
 * Core records with the state it gives, `removal` the actions Core gives without saying for which effect, and `files` what
 * happens to each file. An action joins an owned effect only where it can belong to no other.
 */
export function shownRemovals(project, { inventory, reviewed, unreviewed, otherInstalls, otherInterrupted }) {
  if (inventory?.status === 'timeout') return unavailable('The review took too long and was stopped. Nothing was changed.');
  if (inventory?.status === 'changed') return unavailable('The folder changed during the review. Review it again.');
  if (inventory?.status !== 'ok') return unavailable(text(inventory?.reason) ?? 'Core could not read what is installed in this folder.');
  const placed = member => ({ kind: text(member.kind, 40), path: inside(project, member.path), pointer: text(member.pointer) });
  const changes = list(reviewed).map(({ entry, removal }) => {
    const prepared = list(removal.entries).find(row => row.managementId === entry.managementId);
    const { review } = removal;
    const limit = review ? applyLimit(review, project) : null;
    const files = new Map();
    for (const step of list(review?.steps)) {
      const path = inside(project, step.path), effect = text(step.effect, 40), rank = STRONGEST.indexOf(effect), held = STRONGEST.indexOf(files.get(path));
      if (path !== null && (!files.has(path) || rank >= 0 && (held < 0 || rank < held))) files.set(path, effect);
    }
    const owned = list(entry.members).map(member => ({ ...placed(member), blockId: text(member.blockId), ...(SINGLE.has(member.kind) && { state: text(member.state, 40) }) }));
    const acted = list(prepared?.members).map(member => ({ ...placed(member), action: text(member.action, 40) }));
    const alone = (rows, row) => rows.filter(other => same(other, row)).length === 1;
    const joined = row => SINGLE.has(row.kind) && row.path !== null && alone(owned, row) && alone(acted, row);
    return { managementId: text(entry.managementId, 128), identity: text(entry.change?.identity, 100), installState: typeof entry.installState === 'string' ? entry.installState : undefined,
      disposition: text(prepared?.disposition, 40) ?? 'unavailable', reason: text(removal.reason ?? prepared?.reason),
      ...(limit && { beyondFiles: limit.reason }),
      owned: owned.map(row => ({ ...row, ...(joined(row) && { action: acted.find(other => same(other, row)).action }) })),
      removal: acted.filter(row => !joined(row)), files: [...files].map(([path, effect]) => ({ path, effect })) };
  });
  const interruptedIds = list(otherInterrupted).map(id => text(id, 128)).filter(Boolean);
  return { status: 'reviewed', code: 'REVIEW_ONLY', project, observation: text(inventory.observation, 40), unreviewed, otherInstalls, changes,
    ...(interruptedIds.length && { otherInterrupted: interruptedIds }) };
}

export function createRemovalReview({ consumer, project, managed, administrator }) {
  const lock = projectLock(project);
  let busy = false;

  /** `http` is the response status of a refusal. When the request ends early, `signal` stops the review and its process. */
  return async function run(input, signal) {
    if (managed !== true || typeof administrator !== 'function' || await Promise.resolve().then(administrator).catch(() => false) !== true) {
      return { http: 403, status: 'refused', code: 'ADMINISTRATOR_HOST', reason: 'This review belongs to an organization administrator on a host with an organization destination.' };
    }
    if (input === null || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
      return { http: 400, status: 'refused', code: 'REVIEW_ONLY', reason: 'This review takes no folder, change, review id or approval. Nothing can be applied from it.' };
    }
    if (typeof project !== 'string' || !isAbsolute(project)) return unavailable('Start the host with a configured project folder.');
    if (busy || lock.busy) return unavailable('A different project operation is in progress.');
    busy = true;
    try {
      const [{ api: core }, { api: contracts }] = await Promise.all([loadPublic(consumer, '@aihq/core', '.'), loadPublic(consumer, '@aihq/core', './contracts')]);
      const bound = await checkProjectFolder(project, { coreState: { resolveStateLocation: core.resolveStateLocation, stateLocation: contracts.stateLocation } });
      if (bound.status !== 'ok') return unavailable(bound.reason);
      const before = await stat(bound.project, { bigint: true });
      const answer = await callServiceAsync(consumer, { op: 'removalReview', project: bound.project }, { signal });
      const after = await stat(bound.project, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino) return unavailable('The project folder was replaced during the review.');
      return answer.ok === true ? shownRemovals(bound.project, answer) : unavailable('Core could not review this folder.');
    } catch { return unavailable('Core could not review this folder.'); }
    finally { busy = false; }
  };
}
