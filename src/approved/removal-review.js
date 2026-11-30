import { action, facts, hint, node } from './dom.js';

const endpoint = '/api/approved-removal-review';
const kinds = { file: 'File', 'config-entry': 'Setting', 'config-member': 'Setting', 'text-block': 'Text block', 'hook-group-member': 'Hook' };
const states = { matching: 'as installed', 'changed-by-you': 'changed since it was installed', missing: 'missing', unchecked: 'not checked', 'displaced-by': 'replaced by another install' };
const actions = { remove: 'removal takes it out', restore: 'removal gives back the value that was there before', unregister: 'removal only drops the record',
  'keep-shared': 'kept, another install holds it', 'keep-changed': 'kept, it was changed since', 'keep-required': 'kept, another change requires it' };
const files = { 'remove-file': 'the file is deleted', 'already-satisfied': 'removal changes nothing in the file', unchanged: 'the file stays as it is', conflict: 'the file is in conflict' };

function fileEffect({ kind, file }) {
  if (file === 'replace-file') return kind === 'file' ? 'the file stays with its earlier content' : 'the rest of the file stays';
  return files[file] ?? file;
}

/** One effect of an installed change: what it is, where, who owns it, how it stands and what removing the change does to it. */
export const effectText = (member, owner) => [kinds[member.kind] ?? member.kind, member.path ?? 'outside this folder', member.pointer && 'key ' + member.pointer,
  member.blockId && 'block ' + member.blockId, 'owned by ' + owner, states[member.state] ?? member.state ?? 'state not reported',
  actions[member.action] ?? member.action ?? 'removal does not touch it', fileEffect(member)].filter(Boolean).join(' · ');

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
        : result.changes.length ? 'Reviewed. Nothing was changed, and nothing can be applied from here.' : 'No authored change is installed in this folder.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { button.disabled = false; }
  });

  function show(result) {
    output.append(facts([['Project folder', result.project], ['Core observation', result.observation],
      ['Other installs, not reviewed here', String(result.otherInstalls)], ['Authored changes past the limit', result.unreviewed ? String(result.unreviewed) : null]]));
    for (const change of result.changes) {
      const details = node('details'), effects = node('ul');
      details.open = true;
      effects.append(...change.members.map(member => node('li', effectText(member, change.managementId))));
      details.append(node('summary', change.managementId), facts([['Change identity', change.identity], ['Install state', change.installState],
        ['Removal of this change alone', change.disposition], ['Reason', change.reason]]),
      ...(change.beyondFiles ? [hint(change.beyondFiles)] : []), node('h4', 'Effects, owner and removal'), effects);
      output.append(details);
    }
  }

  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Installed changes and their removal'),
    hint('Reviews the project folder configured on this host. Core says what each authored change owns and what removing that change alone would restore or remove. Whether the policy permits a removal is decided where it is applied.'),
    hint('A change that runs a program is not prepared or applied by this Workbench. Core cannot show or undo what a program did, so no removal is stated for it.'),
    button, status, output);
  return panel;
}
