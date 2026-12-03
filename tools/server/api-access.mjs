const GITHUB = '/api/enterprise/github/';

/**
 * Who may call each endpoint of a host that requires a team session.
 *   entry   needed to sign in; answers without a session and carries no team, project, account or policy data
 *   member  any signed-in role
 *   read    any signed-in role, GET only
 *   admin   a session entered as an administrator
 * An endpoint that is not listed needs an administrator session. A path ending in `/` or `-` covers its family.
 */
export const endpointAccess = new Map(Object.entries({
  ...Object.fromEntries(['state', 'sign-in', 'inspect', 'accept', 'sign-out'].map(name => ['/api/team-entry/' + name, 'entry'])),
  ...Object.fromEntries(['invite', 'invitations', 'revoke'].map(name => ['/api/team-entry/' + name, 'admin'])),
  ...Object.fromEntries(['config', 'policy', 'profiles', 'record', 'history'].map(name => [GITHUB + name, 'read'])),
  ...Object.fromEntries(['inspect', 'compare', 'explain', 'package-check'].map(name => [GITHUB + name, 'member'])),
  ...Object.fromEntries(['preview', 'propose', 'status', 'recovery', 'draft', 'package'].map(name => [GITHUB + name, 'admin'])),
  // A member's own project, under the published policy that Core enforces at Prepare and Apply.
  ...Object.fromEntries(['', '-prepare', '-plan', '-render-check', '-apply', '-cancel', '-inventory', '-observe-native', '-impact'].map(name => ['/api/approved-enterprise' + name, 'member'])),
  ...Object.fromEntries(['', '-prepare', '-plan', '-render-check', '-apply', '-cancel', '-inventory', '-observe-native'].map(name => ['/api/approved-personal' + name, 'member'])),
  ...Object.fromEntries(['personal', 'enterprise'].map(name => ['/api/approved-' + name + '-confirm-home', 'member'])),
  // Several folders inside the member's own configured project, each with its own Core review, admission and Apply.
  ...Object.fromEntries(['prepare', 'apply', 'cancel'].map(name => ['/api/approved-batch-' + name, 'member'])),
  '/api/approved-installed': 'member',
  '/api/approved-removal-review': 'admin', // Reviews only, on an organization's host, and takes no input.
  '/api/machine-trust': 'member', // Only the matching user session can approve a repair on an operator-enabled disposable guest.
  '/api/approved-setup': 'member',
  '/api/approved-profiles': 'read',
  '/api/approved-assessments': 'read',
  '/api/approved-catalog-plan': 'read',
  '/api/approved-tool-plan': 'read',
  '/api/approved-tool-host-check': 'member',
  '/api/approved-evidence': 'read',
  '/api/approved-evidence-action': 'member',
  '/api/repository-scan': 'member',
  '/api/repository-scan-import': 'member',
  // Scan runs, retained output, coverage and advisories: every role scans its own content.
  '/api/repository-scan-cancel': 'member',
  '/api/scan-environment': 'read',
  '/api/scan-ai-consent': 'member',
  '/api/scan-output': 'member',
  '/api/scan-output-file': 'member',
  '/api/scan-advisories': 'member',
  '/api/scan-coverage': 'member',
  // Organization self-scan starts and imports against the organization repository; intake association is part of the administrator's source intake.
  '/api/org-self-scan/': 'admin',
  '/api/source-association': 'admin',
  '/api/authoring-catalog': 'read',
  '/api/authoring-': 'admin',
  '/api/catalog-sets': 'read',
  '/api/catalog-sets/compare': 'member',
  // Changes the inputs of every page this host serves. A member may open only the verified set the published policy names; the route enforces it.
  '/api/catalog-sets/select': 'member',
  '/api/input-identities': 'read',
  '/api/contract-matrix': 'read',
  '/api/contract-check': 'read',
  '/api/packages': 'read',
  '/api/tools': 'read',
  '/api/tool-inspection': 'read',
  '/api/report-render': 'member',
  '/api/report-capture': 'member',
  '/api/report-claims': 'member',
  '/api/report-diagnostics': 'member',
  '/api/native-verification-definitions': 'member',
  '/api/native-verification-result': 'member',
  '/api/batch': 'member',
  ...Object.fromEntries(['review', 'run', 'recover', 'continuation'].map(name => ['/api/batch-' + name, 'member'])),
  ...Object.fromEntries(['report', 'check', 'repairs', 'repair-prepare', 'repair-apply'].map(name => ['/api/readiness-' + name, 'member'])),
  ...Object.fromEntries(['', '/update', '/clients', '/mode'].map(name => ['/api/workbench-settings' + name, 'admin'])),
}));

const families = [...endpointAccess.keys()].filter(path => /[/-]$/.test(path)).sort((a, b) => b.length - a.length);

export function accessOf(pathname) {
  return endpointAccess.get(pathname) ?? endpointAccess.get(families.find(path => pathname.startsWith(path))) ?? 'admin';
}

export function permitted(pathname, method, role) {
  const access = accessOf(pathname);
  return role === 'admin' || access === 'entry' || access === 'member' || access === 'read' && method === 'GET';
}
