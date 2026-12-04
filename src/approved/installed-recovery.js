import { action, field, hint, link, node } from './dom.js';
import { reviewedChange } from './reviewed-change.js';

export const installStateLabel = state => state === 'interrupted' ? 'Interrupted install' : state ?? 'Install state not reported';
export const interruptedExplanation = () => hint('The install stopped before Core finished. Some of its files may already be in the project.');
export const administeredRecovery = () => hint('The Enterprise User who manages this project can review Finish or Remove under the organization policy.');

export function installedRecovery(api, { project, changed }) {
  const output = node('div', null, 'ix-stack');
  output.tabIndex = -1;
  output.setAttribute('aria-label', 'Core recovery review');
  const status = hint('');
  status.setAttribute('role', 'status');
  const controls = node('div', null, 'ix-stack');
  controls.append(status, output);
  let buttons = [];
  const change = reviewedChange(api, { output, status, update: () => {
    for (const button of buttons) button.disabled = change.working;
  }, request: options => ({ client: options.client, scope: 'project', body: { ...options, binding: project(), source: api.published?.source } }),
  transport: (path, body) => ({ url: '/api/approved-installed', body: { ...body, area: 'recovery', action: path.slice(1) } }),
  onApplied: changed, editable: false,
  labels: { ready: 'Review the exact changes Core prepared.', apply: 'Apply reviewed recovery', cancel: 'Cancel recovery review',
    approve: 'I approve the reviewed recovery', applied: 'Core completed the reviewed recovery.', matched: 'Core completed the recovery and matched the reviewed files.' } });

  function actions(entry, scope, verifiedProject) {
    if (scope !== 'project') return hint('Review this account-wide install through the tool that prepared it.');
    const claimed = [...new Set((entry.claims ?? []).filter(claim => claim.project === verifiedProject && claim.cli).map(claim => claim.cli))];
    const authored = Boolean(entry.authored ?? entry.change) && !claimed.length;
    const organizationFile = api.role === 'enterprise' && entry.managementId.startsWith('organization-file-');
    const allowed = api.published?.selection?.clients ?? [];
    const clients = authored && api.role === 'enterprise' ? allowed : claimed;
    const picker = clients.length > 1 ? node('select') : null;
    if (picker) for (const client of clients) picker.append(new Option(client, client));
    const removing = () => picker?.value ?? clients[0];
    const row = node('div', null, 'ix-buttons');
    if (picker) row.append(field(organizationFile ? 'CLI for policy review' : 'CLI for removal', picker));
    if (organizationFile) row.append(hint('Removing an organization file affects every CLI that uses it. Core reviews the removal under the current policy.'));
    const prepare = async (operation, client) => {
      await change.prepare({ operation, managementId: entry.managementId, ...(client && { client }) });
      if (!api.signal.aborted && output.children.length) output.focus();
    };
    if (entry.recovery?.canFinish === true) {
      const finish = action('Finish', () => prepare('finish'));
      finish.setAttribute('aria-label', 'Finish ' + entry.managementId);
      finish.disabled = change.working;
      buttons.push(finish);
      row.append(finish);
    } else {
      row.append(hint(entry.recovery?.reason || 'To finish, reopen the original source and review the selection again.'));
      if (['preview', 'content'].includes(entry.recovery?.reopen) && api.route) {
        row.append(link(entry.recovery.reopen === 'preview' ? 'Open Preview and verify' : 'Open Catalog and your files', api.route(entry.recovery.reopen)));
      }
    }
    if (clients.length || authored && api.role === 'individual') {
      const remove = action('Remove', () => prepare('remove', removing()));
      remove.setAttribute('aria-label', 'Remove ' + entry.managementId);
      remove.disabled = change.working;
      buttons.push(remove);
      row.append(remove);
    } else row.append(hint('Core did not identify a CLI claim you can remove here.'));
    return row;
  }

  return { controls, actions, clearActions() { buttons = []; }, reset() { buttons = []; change.reset(); } };
}
