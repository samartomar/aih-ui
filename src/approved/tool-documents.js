import { action, checkbox, facts, field, fileField, hint, node } from './dom.js';
import { fileBytes, setupMessage, setupRequest } from './setup-host.js';
import { operationPanel } from './operation-panel.js';
import { planResult } from './setup-plan.js';
import { recipeInputs, recipeRecord, routeComparison } from './recipe-setup.js';
import { renderRoutes } from './tool-review.js';

function documentDetails(summary, data) {
  const details = node('details');
  details.append(node('summary', summary), node('pre', JSON.stringify(data, null, 2)));
  return details;
}

export function recipeDocuments(api) {
  const panel = node('details', null, 'ix-evidence-fold');
  const recipeOutput = node('div', null, 'ix-stack');
  const qualificationOutput = node('div', null, 'ix-stack');
  for (const output of [recipeOutput, qualificationOutput]) output.setAttribute('role', 'status');
  const select = node('select');
  select.append(new Option('Review recipe details', ''));
  for (const client of api.data.clients) select.append(new Option(client.name, client.id));
  let qualificationAttempt = 0, prepared;
  const inputs = recipeInputs(api, clearPlan, { automatic: false, labels: { plugin: 'Choose plugin.json', recipe: 'Choose recipe.json',
    repository: 'Recipe source repository', commit: 'Recipe source commit' } });
  const routes = node('div', null, 'ix-stack');
  routes.setAttribute('role', 'status');

  async function readRecipe(withClient) {
    recipeOutput.replaceChildren(hint('Reading the selected recipe documents…'));
    try {
      const { source, choices } = inputs.documents();
      const checked = await inputs.read({ client: withClient ? select.value : undefined, scope: api.draft.scope, source, choices });
      if (!checked) return;
      if (checked.status !== 'ok') {
        recipeOutput.replaceChildren(hint(setupMessage(checked)));
        return;
      }
      const value = checked.recipe;
      const routes = Object.entries(value.routes ?? {}).map(([client, route]) => client + ' · ' + route);
      recipeOutput.replaceChildren(facts([
        ['Recipe ID', value.id], ['Recipe kind', value.kind], ['SHA-256', checked.sha256],
        ['Frameworks', [value.framework, ...(value.frameworks ?? [])].filter(Boolean).join(', ')],
        ['Published routes', routes.join(', ') || 'None declared'],
      ]), ...recipeRecord(value), documentDetails('Recipe members, options, pins and overrides', value), documentDetails('Plugin metadata', checked.plugin));
      if (checked.plan) {
        const label = api.data.clients.find(client => client.id === select.value)?.name ?? select.value;
        recipeOutput.append(hint('Catalog preview for the contributor-declared recipe origin.'), planResult({ name: label }, checked.plan));
        if (checked.plan.plan?.some(step => step.op === 'upstream-setup')) recipeOutput.append(renderRoutes(checked.plan.plan));
      }
    } catch {
      if (!api.signal.aborted) recipeOutput.replaceChildren(hint('Catalog could not read the recipe.'));
    }
  }
  function clearPlan(cause) {
    if (cause === 'documents') recipeOutput.replaceChildren();
    prepared?.reset();
    inputs.cancel();
    compare.clear();
    recipeOutput.querySelector('.ix-tool-card')?.remove();
    const chosen = inputs.chosen();
    read.disabled = compare.button.disabled = !chosen;
    review.disabled = !chosen || !select.value;
  }
  select.addEventListener('input', clearPlan);
  const read = action('Read recipe documents', () => readRecipe(false));
  const review = action('Preview recipe route', () => readRecipe(true));
  const proof = checkbox('Include the recipe documents as proof of its origin', true, () => {});
  const compare = routeComparison(api, { label: 'Compare recipe routes', documents: () => inputs.documents(), output: routes, clients: () => api.draft.clients });
  clearPlan();
  if (api.role !== 'admin') prepared = operationPanel(api, { title: 'Prepare this recipe', label: 'Prepare recipe changes',
    clients: api.data.clients.filter(client => api.draft.clients.includes(client.id)),
    build() {
      if (!inputs.chosen()) throw Error('Choose plugin.json and recipe.json first.');
      return { scope: api.draft.scope ?? 'project', recipe: { ...inputs.documents(), proof: proof.querySelector('input').checked } };
    } });
  proof.addEventListener('change', () => prepared?.reset());
  panel.append(node('summary', 'Inspect recipe and qualification documents'),
    ...inputs.files, read, field('Recipe target', select), ...inputs.origin,
    inputs.choices, review, compare.button, recipeOutput, routes,
    ...(prepared ? [proof, prepared.node] : []),
    fileField('Open a Catalog qualification record', '.json,application/json', async file => {
      const began = ++qualificationAttempt;
      qualificationOutput.replaceChildren(hint('Checking the qualification record…'));
      try {
        const checked = await setupRequest('inspect-qualification', { document: await fileBytes(file, 512 * 1024) }, api.signal);
        if (began !== qualificationAttempt || api.signal.aborted) return;
        qualificationOutput.replaceChildren(checked.status === 'ok'
          ? documentDetails('Canonical qualification · ' + checked.sha256, checked.qualification) : hint(setupMessage(checked)));
      } catch {
        if (began === qualificationAttempt && !api.signal.aborted) qualificationOutput.replaceChildren(hint('The qualification record could not be read.'));
      }
    }, api.status), qualificationOutput);
  return panel;
}
