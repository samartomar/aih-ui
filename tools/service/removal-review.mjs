// What removing each authored change of one project folder would do, prepared in this short-lived service process.
//
// Core's removal review comes with a handle that could be applied. It is never read here, and it is lost with this process,
// which ends with its answer. Only authored changes are prepared: their claims hold files, settings, text and hooks, so
// no review here looks for a client or a program.
import * as core from '@aihq/core';
import { reviewControls } from './machine-review.mjs';

const MAXIMUM = 32;

export async function removalReview({ project }) {
  const target = { project };
  const controls = reviewControls();
  const inventory = await core.list({ target, scope: 'project' }, { signal: controls.signal });
  if (inventory.status !== 'ok') return { inventory: { status: inventory.status, reason: inventory.reason } };
  const changes = inventory.entries.filter(entry => entry.change);
  const reviewed = [];
  for (const entry of changes.slice(0, MAXIMUM)) {
    const { status, code, reason, problems, entries, review } = await core.prepareRemoval(
      { target, scope: 'project', removals: [{ managementId: entry.managementId }] }, controls);
    reviewed.push({ entry, removal: { status, code, reason: reason ?? problems?.[0]?.message, entries, review } });
  }
  // Core takes no lock to review. A change by anyone, in this process or another, shows in a second reading.
  const again = await core.list({ target, scope: 'project' }, { signal: controls.signal });
  if (JSON.stringify(again.entries) !== JSON.stringify(inventory.entries)) return { inventory: { status: 'changed' } };
  return { inventory: { status: 'ok', observation: inventory.observation }, reviewed,
    unreviewed: changes.length - reviewed.length, otherInstalls: inventory.entries.length - changes.length };
}
