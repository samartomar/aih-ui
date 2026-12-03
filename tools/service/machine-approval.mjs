// One disposable-guest review per child. Core owns both the handle and its staged files here.
import * as core from '@aihq/core';
import { withPreparedRepair } from './approved-diagnostics.mjs';
import { reviewControls } from './machine-review.mjs';

const send = value => new Promise(resolve => {
  if (!process.connected) return resolve();
  process.send(value, () => resolve());
});

process.once('message', async ({ input, removal }) => {
  try {
    async function present({ status, code, reason, problems, review, entries, handle }, guidance) {
      const applicable = Boolean(handle && typeof core.apply === 'function' && review?.scope === 'user' &&
        review.request === (removal ? 'removal' : 'repair') && /^[a-f0-9]{64}$/.test(review.reviewDigest) &&
        !review.conflicts?.length && (removal ? status === 'ok' && !entries?.some(entry => entry.status === 'partial') : status === 'ready'));
      if (!applicable) return send({ prepared: { status, code, reason, problems, review, entries }, guidance });
      const approval = new Promise(resolve => {
        process.once('disconnect', () => resolve(null));
        process.once('message', resolve);
      });
      if (!process.connected) return;
      await send({ prepared: { status, code, reason, problems, review, entries, handle: true }, guidance });
      const selected = await approval;
      if (selected?.reviewDigest !== review.reviewDigest) return;
      const result = await core.apply(handle, { approved: true, origin: 'interactive', reviewDigest: review.reviewDigest }, reviewControls());
      const { completion, code: applyCode, reason: applyReason, steps, runId, reviewDigest } = result;
      await send({ result: { completion, code: applyCode, reason: applyReason, steps, runId, reviewDigest } });
    }
    if (removal) await present(await core.prepareRemoval(removal, reviewControls()));
    else await withPreparedRepair(input, present, { disposable: true });
  } catch {
    await send({ failed: true });
  } finally {
    if (process.connected) process.disconnect();
  }
});
