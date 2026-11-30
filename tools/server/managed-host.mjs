// A host with an organization destination takes its authority from that policy. These endpoints have no way to ask it.
const REFUSED = new Set(['/api/readiness-repair-prepare', '/api/readiness-repair-apply', '/api/batch-run']);

export const managedHostReason = 'This host uses an organization policy for changes. Open the Enterprise User setup to review and apply changes.';

/** Whether a managed host refuses this request before anything handles it: every personal change, readiness repair and batch run. */
export const managedRefused = (pathname, method) => method !== 'GET' &&
  (REFUSED.has(pathname) || /^\/api\/approved-personal(?:-|$)/.test(pathname));
