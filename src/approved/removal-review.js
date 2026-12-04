import { action, facts, hint, node } from './dom.js';
import { administeredRecovery, installStateLabel, interruptedExplanation } from './installed-recovery.js';

const endpoint = '/api/approved-removal-review';
const kinds = { file: 'File', 'config-entry': 'Setting', 'config-member': 'List entries', 'text-block': 'Text block', 'hook-group-member': 'Hooks' };
const states = { matching: 'as installed', 'changed-by-you': 'changed since it was installed', missing: 'missing', unchecked: 'not checked', 'displaced-by': 'replaced by another install',
  generated: 'as installed, beside files that a file browser or runtime made' };
const actions = { remove: 'gone after removal', restore: 'back to its earlier value after removal', unregister: 'removal drops its record only', 'keep-shared': 'kept, another install holds it',
  'keep-changed': 'kept as it is now', 'keep-required': 'kept, it is the licence or notice of content that is kept' };
const effects = { 'remove-file': 'the file is deleted', 'replace-file': 'the file is rewritten', 'create-file': 'the file is created', conflict: 'the file is in conflict',
  'already-satisfied': 'the file does not change', unchanged: 'the file does not change', skipped: 'the file does not change' };
const say = (labels, value) => labels[value] ?? value;
const line = parts => parts.filter(Boolean).join(' · ');
const place = row => [say(kinds, row.kind), row.path ?? 'outside this folder', row.pointer && 'key ' + row.pointer, row.blockId && 'block ' + row.blockId];
const single = new Set(['file', 'config-entry', 'text-block']);

/** Every statement about one installed change: what it owns, what Core's removal does where it does not say to which effect, and each file. */
export const effectLines = change => [
  ...change.owned.map(row => line([...place(row), 'owned by ' + change.managementId,
    single.has(row.kind) ? say(states, row.state) ?? 'state not reported' : 'Core reports these together for a file, so no state is stated', say(actions, row.action)])),
  ...change.removal.map(row => line(['On removal', ...place(row), 'one or more of them: ' + say(actions, row.action), 'Core does not say which'])),
  ...change.files.map(row => line(['On removal', row.path, say(effects, row.effect)])),
  ...(change.removal.length || change.files.length || change.owned.some(row => row.action) ? [] : ['On removal · Core states nothing for this change']),
];

// What is installed in this host's folder and what removing it would do. It can only be applied elsewhere.
export function removalReview(api) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const button = action('Review installed changes and their removal', async () => {
    button.disabled = true;
    output.replaceChildren();
    status.textContent = 'Core is reviewing this folder.';
    try {
      const response = await fetch(endpoint, { method: 'POST', signal: api.signal, headers: { 'content-type': 'application/json' }, body: '{}' });
      const result = await response.json();
      if (api.signal.aborted) return;
      if (result.status === 'reviewed') show(result);
      status.textContent = result.status !== 'reviewed' ? result.reason ?? result.status
        : result.changes.length || result.otherInterrupted?.length ? 'Reviewed. Nothing was changed, and nothing can be applied from here.' : 'No authored change is installed in this folder.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { button.disabled = false; }
  });

  function show(result) {
    output.append(facts([['Project folder', result.project], ['Core observation', result.observation],
      ['Other installs, not reviewed here', String(result.otherInstalls)], ['Authored changes past the limit', result.unreviewed ? String(result.unreviewed) : null]]));
    for (const change of result.changes) {
      const details = node('details'), rows = node('ul');
      details.open = true;
      rows.append(...effectLines(change).map(text => node('li', text)));
      details.append(node('summary', change.managementId), facts([['Change identity', change.identity], ['Install state', installStateLabel(change.installState)],
        ['Removal of this change alone', change.disposition], ['Reason', change.reason]]),
      ...(change.installState === 'interrupted' ? [interruptedExplanation(), administeredRecovery()] : []),
      ...(change.beyondFiles ? [hint(change.beyondFiles)] : []), node('h4', 'Effects, owner and removal'), rows);
      output.append(details);
    }
    for (const managementId of result.otherInterrupted ?? []) output.append(node('h4', managementId + ' · Interrupted install'), interruptedExplanation(), administeredRecovery());
  }

  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Installed changes and their removal'),
    hint('Reviews the project folder configured on this host. Core says what each authored change owns and what removing that change alone would restore or remove. Whether the policy permits a removal is decided where it is applied.'),
    hint('This Workbench does not prepare or apply a change that runs a program. Core\'s record does not say whether an installed change also ran a program. Only its recorded file effects are listed.'),
    button, status, output);
  return panel;
}
