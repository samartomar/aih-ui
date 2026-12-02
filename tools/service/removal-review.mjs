// What removing each authored change of one project folder would do, prepared in this short-lived service process.
//
// Core's removal review comes with a handle that could be applied. It is never read here, and it is lost with this process,
// which ends with its answer. Of the review only what the host reads is returned, so its digest does not leave either.
// Only authored changes are prepared. Core records their file effects and
// not whether they also ran a program, and reviewing their removal starts none.
import { setImmediate } from 'node:timers/promises';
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
    await setImmediate(); // The time limit is a timer, which needs a turn of its own between two reviews.
    if (controls.signal.aborted) return { inventory: { status: 'timeout' } };
    const { status, code, reason, problems, entries, review } = await core.prepareRemoval(
      { target, scope: 'project', removals: [{ managementId: entry.managementId }] }, controls);
    reviewed.push({ entry, removal: { status, code, reason: reason ?? problems?.[0]?.message, entries,
      ...(review && { review: { request: review.request, scope: review.scope, steps: review.steps, checks: review.checks, environment: review.environment } }) } });
  }
  // Core takes no lock to review. A change by anyone, in this process or another, shows in a second reading.
  const again = await core.list({ target, scope: 'project' }, { signal: controls.signal });
  if (controls.signal.aborted) return { inventory: { status: 'timeout' } };
  if (again.status !== 'ok') return { inventory: { status: again.status, reason: again.reason } };
  if (JSON.stringify(again.entries) !== JSON.stringify(inventory.entries)) return { inventory: { status: 'changed' } };
  return { inventory: { status: 'ok', observation: inventory.observation }, reviewed,
    unreviewed: changes.length - reviewed.length, otherInstalls: inventory.entries.length - changes.length,
    otherInterrupted: inventory.entries.filter(entry => entry.installState === 'interrupted' && !reviewed.some(row => row.entry === entry))
      .map(entry => entry.managementId) };
}
