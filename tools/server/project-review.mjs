export const reviewMatches = (review, { id, reviewDigest, session }) =>
  review && review.id === id && review.digest === reviewDigest && review.session === session;

export function preparedReview(result) {
  const review = result.review;
  const read = result.status === 'ok' && result.handle
    ? result.entries?.some(entry => entry.status === 'partial') ? 'partial' : 'ready'
    : result.status;
  // A denial is never applicable, whatever else the answer carries.
  const status = result.code === 'AUTHORITY_DENIED' && ['ready', 'partial'].includes(read) ? 'blocked' : read;
  // Core says which change it kept. The reason is the one a person needs to act on.
  const retained = !result.handle && result.entries?.some(entry => entry.disposition === 'retained');
  const reason = result.reason ?? (retained ? 'Core kept a change that another installed change still requires.' : undefined);
  return {
    status,
    ...(review && { review }),
    ...(result.entries && { entries: result.entries }),
    ...(result.code && { code: result.code }),
    ...(reason && { reason }),
    ...(result.code === 'input-missing' && { missingInput: { item: result.item, input: result.input } }),
    diagnostics: result.diagnostics ?? result.problems ?? review?.organization?.denials ?? [],
  };
}

export async function projectInventory(core, project, scope = 'project') {
  if (typeof core.list !== 'function') return { status: 'unavailable', reason: 'Core does not publish inventory.' };
  const result = await core.list({ target: { project }, scope });
  if (result.status !== 'ok') {
    return { status: 'unavailable', reason: result.reason ?? 'Core could not read installed ownership.', diagnostics: result.diagnostics ?? [] };
  }
  return { status: 'ready', project, scope, observation: result.observation, entries: result.entries };
}

export async function currentClaim(core, project, client, managementId, scope = 'project', ownInstructions) {
  if (typeof managementId !== 'string' || !managementId) return false;
  const inventory = await projectInventory(core, project, scope);
  return inventory.entries?.find(entry => entry.managementId === managementId && (entry.switchOff?.cli === client ||
    entry.claims?.some(claim => claim.cli === client && claim.project === project) ||
    // Core records no client for an authored change. This project's inventory holds it, and the client names its entry file.
    (entry.change && scope === 'project' && managementId === ownInstructions)));
}

export function reviewOutcome(result) {
  return {
    ...(result.steps && { steps: result.steps.map(({ step, managementId, application, verification }) => ({ step, managementId, application, verification })) }),
    status: result.completion === 'complete' ? 'applied' : result.completion ?? 'incomplete',
    completion: result.completion,
    code: result.code,
    reason: result.reason,
    changed: result.changed,
    diagnostics: result.diagnostics ?? result.problems ?? [],
    members: result.members,
    operations: result.operations,
    reviewDigest: result.reviewDigest,
    runId: result.runId,
  };
}
