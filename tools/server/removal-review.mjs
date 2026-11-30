// An administrator's review of what is installed in this host's configured project folder: who owns each effect and what
// removing it would restore or remove. It is a review only. The page names no folder and no change, the review is prepared in
// a service process that ends with its answer (tools/service/removal-review.mjs), and no id, digest or handle leaves it.
// Core names places and kinds. No file content is shown, and neither is another folder or the account's own setup.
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

/** What the page shows of the service process's answer. Every field is named here, so nothing else passes. */
export function shownRemovals(project, { inventory, reviewed, unreviewed, otherInstalls }) {
  if (inventory?.status !== 'ok') return unavailable(text(inventory?.reason) ?? 'Core could not read what is installed in this folder.');
  const placed = member => ({ kind: text(member.kind, 40), path: inside(project, member.path), pointer: text(member.pointer), blockId: text(member.blockId) });
  const changes = list(reviewed).map(({ entry, removal }) => {
    const prepared = list(removal.entries).find(row => row.managementId === entry.managementId);
    const { review } = removal;
    const limit = review ? applyLimit(review, project) : null;
    const effects = new Map(list(review?.steps).map(step => [inside(project, step.path), text(step.effect, 40)]));
    const owned = list(entry.members).map(member => ({ ...placed(member), state: text(member.state, 40) }));
    const acted = list(prepared?.members).map(member => {
      const place = placed(member), now = owned.find(row => same(row, place));
      return { ...place, blockId: place.blockId ?? now?.blockId, state: now?.state, action: text(member.action, 40), file: place.path === null ? undefined : effects.get(place.path) };
    });
    return { managementId: text(entry.managementId, 128), identity: text(entry.change?.identity, 100), installState: text(entry.installState, 40),
      disposition: text(prepared?.disposition, 40) ?? 'unavailable', reason: text(removal.reason ?? prepared?.reason),
      ...(limit && { beyondFiles: limit.reason }),
      // A member the removal does not act on is still listed with its state.
      members: [...acted, ...owned.filter(row => !acted.some(member => same(member, row)))] };
  });
  return { status: 'reviewed', code: 'REVIEW_ONLY', project, observation: text(inventory.observation, 40), unreviewed, otherInstalls, changes };
}

export function createRemovalReview({ consumer, project, managed, administrator }) {
  const lock = projectLock(project);
  let busy = false;

  /** `http` is the response status of a refusal. */
  return async function run(input) {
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
      const answer = await callServiceAsync(consumer, { op: 'removalReview', project: bound.project });
      const after = await stat(bound.project, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino) return unavailable('The project folder was replaced during the review.');
      return answer.ok === true ? shownRemovals(bound.project, answer) : unavailable('Core could not review this folder.');
    } catch { return unavailable('Core could not review this folder.'); }
    finally { busy = false; }
  };
}
