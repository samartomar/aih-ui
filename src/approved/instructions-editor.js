import { action, field, hint, input, node, section } from './dom.js';
import { operationPanel } from './operation-review.js';

/** Undo for the supporting instructions, and their reviewed placement as one marked block in a client's entry file. */
export function instructionsEditor(api, control, clients) {
  const history = [control.value];
  const undo = action('Undo instruction edit', () => {
    if (history.length < 2) return;
    history.pop();
    control.value = history.at(-1);
    api.change('instructions', control.value);
    undo.disabled = history.length < 2;
    panel?.reset();
  });
  undo.disabled = true;
  control.addEventListener('change', () => {
    if (control.value === history.at(-1)) return;
    history.push(control.value);
    undo.disabled = false;
    panel?.reset();
  });
  const box = node('div', null, 'ix-stack');
  box.append(undo);
  const panel = clients.length && api.role !== 'admin' ? operationPanel(api, { title: 'Place these instructions in the project', clients,
    label: 'Prepare project instructions',
    build() {
      if (!control.value.trim()) throw Error('Enter the instructions first.');
      return { instructions: { text: control.value } };
    } }) : null;
  if (panel) {
    panel.node.prepend(hint('Core owns only its marked block. Your own notes in the same file stay as they are.'));
    box.append(panel.node);
  }
  return section(null, box);
}

/** The supporting instructions field and their reviewed placement, for a step that holds no other copy of the field. */
export function projectInstructions(api, clients) {
  const control = input(api.draft.instructions, value => api.change('instructions', value), true);
  return section('Project instructions',
    hint('These are the supporting instructions in your draft. Placing or updating them is reviewed here; to remove them, review their removal under Installed files and ownership on this step.'),
    field('Supporting instructions', control), instructionsEditor(api, control, clients));
}
