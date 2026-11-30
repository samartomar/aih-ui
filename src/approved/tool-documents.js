import { action, checkbox, facts, field, fileField, hint, input, node } from './dom.js';
import { fileBytes, setupMessage, setupRequest } from './setup-host.js';
import { operationPanel } from './operation-review.js';
import { planResult } from './setup-plan.js';
import { recipeRecord, routeCards } from './recipe-setup.js';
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
  const repository = input('', () => {});
  repository.type = 'url';
  const commit = input('', () => {});
  commit.maxLength = 40;
  const choicesBox = node('div', null, 'ix-stack');
  let recipe, plugin, currentChoices = {}, recipeSha, recipeAttempt = 0, qualificationAttempt = 0;

  async function readRecipe(withClient) {
    const began = ++recipeAttempt;
    recipeOutput.replaceChildren(hint('Reading the selected recipe documents…'));
    try {
      const checked = await setupRequest('inspect-recipe', {
        recipe, plugin, client: withClient ? select.value : undefined, scope: api.draft.scope,
        source: { repository: repository.value.trim(), commit: commit.value.trim() }, choices: currentChoices,
      }, api.signal);
      if (began !== recipeAttempt || api.signal.aborted) return;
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
      if (recipeSha === checked.sha256) return;
      recipeSha = checked.sha256;
      currentChoices = {};
      choicesBox.replaceChildren();
      for (const option of value.options ?? []) {
        const group = node('fieldset');
        const selected = new Set(option.items.filter(member => member.preTicked).map(member => member.item));
        group.append(node('legend', option.id + ' · ' + option.pick));
        const fields = new Map();
        for (const { item } of option.items) {
          const label = checkbox(item, selected.has(item), checked => {
            if (checked && option.pick === 'one') {
              for (const control of fields.values()) control.checked = false;
              selected.clear();
              fields.get(item).checked = true;
            }
            if (checked) selected.add(item);
            else selected.delete(item);
            currentChoices = { ...currentChoices, [option.id]: [...selected] };
            clearPlan();
          });
          fields.set(item, label.querySelector('input'));
          group.append(label);
        }
        choicesBox.append(group);
      }
    } catch {
      if (began === recipeAttempt && !api.signal.aborted) recipeOutput.replaceChildren(hint('Catalog could not read the recipe.'));
    }
  }
  function changed() {
    recipeAttempt++;
    recipeOutput.replaceChildren();
    choicesBox.replaceChildren();
    recipeSha = undefined;
    currentChoices = {};
    read.disabled = !recipe || !plugin;
    review.disabled = read.disabled || !select.value;
    compare.disabled = read.disabled;
    routes.replaceChildren();
  }
  function clearPlan() {
    recipeAttempt++;
    routes.replaceChildren();
    recipeOutput.querySelector('.ix-tool-card')?.remove();
    review.disabled = read.disabled || !select.value;
  }
  for (const control of [select, repository, commit]) control.addEventListener('input', clearPlan);
  const read = action('Read recipe documents', () => readRecipe(false));
  const review = action('Preview recipe route', () => readRecipe(true));
  const proof = checkbox('Include the recipe documents as proof of its origin', true, () => {});
  const routes = node('div', null, 'ix-stack');
  routes.setAttribute('role', 'status');
  const compare = action('Compare recipe routes', async () => {
    const began = ++recipeAttempt;
    routes.replaceChildren(hint('Planning the same selection through each route…'));
    try {
      const result = await setupRequest('compare-recipe', { recipe, plugin, scope: api.draft.scope, choices: currentChoices,
        clients: api.draft.clients, source: { repository: repository.value.trim(), commit: commit.value.trim() } }, api.signal);
      if (began !== recipeAttempt || api.signal.aborted) return;
      routes.replaceChildren(...(result.status === 'ok' ? routeCards(result, api) : [hint(setupMessage(result))]));
    } catch {
      if (began === recipeAttempt && !api.signal.aborted) routes.replaceChildren(hint('Catalog could not compare the recipe routes.'));
    }
  });
  changed();
  panel.append(node('summary', 'Inspect recipe and qualification documents'),
    fileField('Choose plugin.json', '.json,application/json', async file => {
      plugin = await fileBytes(file, 64 * 1024);
      changed();
    }, api.status),
    fileField('Choose recipe.json', '.json,application/json', async file => {
      recipe = await fileBytes(file, 384 * 1024);
      changed();
    }, api.status),
    read, field('Recipe target', select), field('Recipe source repository', repository), field('Recipe source commit', commit),
    choicesBox, review, compare, recipeOutput, routes,
    ...(api.role === 'admin' ? [] : [proof, operationPanel(api, { title: 'Prepare this recipe', label: 'Prepare recipe changes',
      clients: api.data.clients.filter(client => api.draft.clients.includes(client.id)),
      build() {
        if (!recipe || !plugin) throw Error('Choose plugin.json and recipe.json first.');
        return { scope: api.draft.scope ?? 'project', recipe: { recipe, plugin, choices: currentChoices, proof: proof.querySelector('input').checked,
          source: { repository: repository.value.trim(), commit: commit.value.trim() } } };
      } }).node]),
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
