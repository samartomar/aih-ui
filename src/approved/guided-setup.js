import { detectStack, MANIFEST_BYTE_LIMIT, provenanceText, suggestStarters, wantsContent } from '../app/guided-rules.js';
import { action, checkbox, facts, field, hint, input, link, node, section } from './dom.js';

export function guidedSetup(api) {
  const { draft, viewState, data } = api;
  const panel = node('details', null, 'ix-evidence-fold');
  panel.open = draft.assistance === 'guided';
  const choose = node('input');
  choose.type = 'file';
  choose.setAttribute('webkitdirectory', '');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const results = node('div', null, 'ix-stack');
  let attempt = 0;
  const detachRoot = path => path.split('/').slice(1).join('/');
  choose.addEventListener('change', async () => {
    const began = ++attempt;
    const files = Array.from(choose.files);
    choose.value = '';
    if (!files.length) return;
    if (files.length > 5000) {
      output.replaceChildren(hint('Choose a folder with at most 5,000 files.'));
      return;
    }
    output.replaceChildren(hint('Checking the selected folder…'));
    try {
      const entries = await Promise.all(files.map(async file => {
        const path = detachRoot(file.webkitRelativePath);
        const text = wantsContent(path) && file.size <= MANIFEST_BYTE_LIMIT ? await file.text() : undefined;
        return { path, text };
      }));
      if (began !== attempt || api.signal.aborted) return;
      viewState.detections = detectStack(entries).detections;
      renderFolder();
      results.replaceChildren();
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('The folder check could not be completed.'));
    }
  });
  function renderFolder() {
    const detections = viewState.detections;
    output.replaceChildren(detections?.length
      ? facts(detections.map(entry => [entry.label, provenanceText(entry)]))
      : hint(detections ? 'No known technologies or instruction files were found.' : 'Select a folder to see which files informed the suggestions.'));
  }
  const goal = input(draft.goal, value => {
    api.change('goal', value);
    results.replaceChildren();
  });
  goal.maxLength = 300;
  const suggest = action('Review starter suggestions', () => {
    results.replaceChildren();
    if (!goal.value.trim()) {
      results.append(hint('Enter a setup goal.'));
      goal.focus();
      return;
    }
    // The guidance rules consume logical Catalog IDs. Ambiguous published revisions stay out of suggestions.
    const unique = new Map();
    for (const item of data.items) {
      if (data.itemClients && draft.clients.some(client => !data.itemClients[item.id]?.includes(client))) continue;
      unique.set(item.itemId, unique.has(item.itemId) ? null : item);
    }
    const catalogItems = [...unique.values()].filter(Boolean).map(item => ({
      id: item.itemId, kind: item.kind, label: item.title, description: item.description,
    }));
    const guidance = suggestStarters({ goal: goal.value, detections: viewState.detections,
      projectInspected: Boolean(viewState.detections), clients: draft.clients, catalogItems });
    results.append(hint(guidance.message));
    if (!guidance.choices.length) {
      results.append(link('Browse Catalog', api.route(api.role === 'admin' ? 'catalog' : 'content')));
      return;
    }
    const chosen = new Set();
    const choices = node('fieldset', null, 'ix-stack');
    choices.append(node('legend', 'Starter choices'));
    for (const item of guidance.choices) choices.append(
      checkbox(item.label, false, checked => {
        if (checked) chosen.add(item.itemId);
        else chosen.delete(item.itemId);
        add.disabled = !chosen.size;
      }), hint(item.why));
    const add = action('Add chosen suggestions', () => {
      const ids = [...chosen].map(id => unique.get(id).id);
      api.change('items', [...new Set([...draft.items, ...ids])]);
      api.status('Selected suggestions added to the draft.');
      add.disabled = true;
    });
    add.disabled = true;
    results.append(choices, add);
  });
  panel.addEventListener('toggle', () => api.change('assistance', panel.open ? 'guided' : 'direct'));
  panel.append(node('summary', 'Guided setup'), field('Setup goal', goal), field('Inspect a folder', choose),
    output, suggest, results);
  renderFolder();
  const context = section('Workspace context', facts([
    ['Project folder', api.workspace.project ?? 'No project folder is configured'],
    ['Organization', api.workspace.organization || draft.organization || null],
    ['Selected targets', data.clients.filter(client => draft.clients.includes(client.id)).map(client => client.name).join(', ') || 'None'],
  ]));
  return [context, panel];
}
