// One machine trust review, prepared in this short-lived service process and never applied.
//
// While it reviews, Core keeps generated certificate material in its own work area in the account home. Core publishes
// no call that discards a prepared request: it removes that material itself when the process that prepared it ends.
// So every such review runs here, where the process ends with the answer, and never in the long-lived host.
import * as core from '@aihq/core';
import { readPublicCaPem, withRepairCertificate } from './repair-certificate.mjs';

// Below the host's own limit for a service process, so a slow review is cancelled by Core instead of being killed.
export const REVIEW_LIMIT_MS = 90_000;
export const reviewControls = () => ({ logging: 'off', signal: AbortSignal.timeout(REVIEW_LIMIT_MS) });

export async function machineReview({ request, removal, certificate }) {
  let prepared;
  if (removal) prepared = await core.prepareRemoval(removal, reviewControls());
  else if (certificate === undefined) prepared = await core.prepare({ ...request, sources: { os: true, supplied: [] } }, reviewControls());
  else {
    const pem = readPublicCaPem(certificate);
    if (!pem) return { certificate: 'invalid' };
    prepared = await withRepairCertificate(pem, sources => core.prepare({ ...request, sources }, reviewControls()));
  }
  // The handle stays here and is lost with this process. Only whether Core gave one is reported.
  const { status, code, reason, problems, review, entries, handle } = prepared;
  return { prepared: { status, code, reason, problems, review, entries, handle: Boolean(handle) } };
}
