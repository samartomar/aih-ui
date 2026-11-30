import { action, checkbox, facts, field, fileField, hint, input, node, section } from './dom.js';
import { fileBytes, setupMessage, setupRequest } from './setup-host.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const pin = value => value ? value.repository + ' @ ' + value.commit : null;
const pins = content => content?.repository ? pin(content)
  : Object.entries(content ?? {}).map(([framework, value]) => framework + ': ' + pin(value)).join(' · ');

// The parts of a recipe a person needs before choosing it.
export function recipeRecord(value) {
  const members = value.members ?? [];
  return [facts([
    ['Type', value.kind], ['Required frameworks', [value.framework, ...(value.frameworks ?? [])].filter(Boolean).join(', ')],
    ['Depends on', value.requires?.join(', ') || 'No other recipe'],
    ['Upstream pins', pins(value.content)], ['Catalog data', pin(value.data)],
    ['Client routes', Object.entries(value.routes ?? {}).map(([client, route]) => client + ' · ' + route).join(', ') || 'None named. Every client uses items.'],
    ['Type limits by client', Object.entries(value.clis ?? {}).map(([client, kinds]) => client + ' · ' + kinds.join(', ')).join(' · ') || 'None'],
    ['Replaces built-ins', value.overrides?.map(entry => entry.item + ' replaces ' + entry.replaces).join(' · ') || 'None'],
  ]), node('h4', 'Members'), list(members.map(member => member.item + (member.preTicked ? ' · included' : ' · left out unless chosen'))),
  ...(value.options ?? []).flatMap(option => [node('h4', 'Choice: ' + option.id + ' · pick ' + option.pick),
    list(option.items.map(member => member.item + (member.preTicked ? ' · suggested' : ' · optional')))])];
}

export function routeCards(result, api) {
  const grid = node('div', null, 'ix-compare-grid');
  const name = id => api.data.clients.find(client => client.id === id)?.name ?? id;
  for (const route of result.routes) {
    const state = route.reviewable ? 'Can be reviewed by this host' : 'Preview only';
    grid.append(section(name(route.client), facts([
      ['Route', route.declared ?? 'Not named by this recipe'],
      ['Route used', !route.declared ? route.used + ' (Catalog’s route for a client the recipe does not name)'
        : route.used !== route.declared ? route.used + ' (declared ' + route.declared + ' is unavailable here)' : route.used],
      ['This host', state],
      ['Plan', route.status], ['Steps', route.steps === undefined ? null : String(route.steps)],
      ['Operations', route.operations?.join(', ') || null],
      ['Installed as one unit', route.whole ? 'Yes. The client’s own program places the members.' : null],
      ['Usable members', route.usable?.join(', ') || 'None'],
      ['Omitted members', route.omitted?.join(', ') || 'None'],
      ['Types placed here', route.kinds?.join(', ') ?? null],
      ['Prerequisites', route.prerequisites?.join(', ') || 'None declared'],
      ['Upstream plugin', route.plugin && [route.plugin.plugin, route.plugin.path, route.plugin.commit].join(' · ')],
      ['Upstream program', route.commands?.map(command => command.join(' ')).join(' · ') || null],
      ['Upstream setup source', route.setup && pin(route.setup)],
      ['Warnings', route.warnings?.join(', ') || null],
      ['Catalog reasons', route.reasons?.join(' · ') || null],
      ['Recipe origin', route.origin && [route.origin.id, route.origin.sha256, route.origin.repository, route.origin.commit].join(' · ')],
    ])));
  }
  return [facts([['Recipe', result.id + ' · ' + result.kind], ['Recipe SHA-256', result.sha256], ['Scope', result.scope],
    ['Required members', result.required.join(', ')],
    ['Choices', result.options.map(option => option.id + ': ' + (option.chosen.join(', ') || 'none chosen')).join(' · ') || 'None'],
    ['Replaces built-ins', result.overrides.map(entry => entry.item + ' replaces ' + entry.replaces).join(' · ') || 'None']]), grid];
}

// Opens one recipe's two documents, its declared source and its choices. Nothing is stored in the browser.
export function recipeInputs(api, changed) {
  const box = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const choicesBox = node('div', null, 'ix-stack');
  const repository = input('', () => changed());
  repository.type = 'url';
  const commit = input('', () => changed());
  commit.maxLength = 40;
  let plugin, recipe, choices = {}, document, attempt = 0;
  async function read() {
    const began = ++attempt;
    document = undefined;
    choices = {};
    choicesBox.replaceChildren();
    changed();
    if (!plugin || !recipe) return;
    const checked = await setupRequest('inspect-recipe', { plugin, recipe }, api.signal).catch(() => ({ status: 'unavailable', reason: 'Catalog could not read the recipe.' }));
    if (began !== attempt || api.signal.aborted) return;
    if (checked.status !== 'ok') {
      status.textContent = setupMessage(checked);
      return;
    }
    document = checked;
    status.textContent = [checked.recipe.id, checked.recipe.kind, checked.sha256].join(' · ');
    for (const option of checked.recipe.options ?? []) {
      const group = node('fieldset');
      group.append(node('legend', option.id + ' · ' + option.pick));
      const chosen = new Set(option.items.filter(member => member.preTicked).map(member => member.item));
      const controls = new Map();
      for (const { item } of option.items) {
        const label = checkbox(item, chosen.has(item), on => {
          if (on && option.pick === 'one') {
            for (const control of controls.values()) control.checked = false;
            chosen.clear();
            controls.get(item).checked = true;
          }
          if (on) chosen.add(item);
          else chosen.delete(item);
          choices = { ...choices, [option.id]: [...chosen] };
          changed();
        });
        controls.set(item, label.querySelector('input'));
        group.append(label);
      }
      choicesBox.append(group);
    }
    changed();
  }
  box.append(fileField('Recipe plugin.json', '.json,application/json', async file => {
    plugin = await fileBytes(file, 64 * 1024);
    await read();
  }, api.status), fileField('Recipe recipe.json', '.json,application/json', async file => {
    recipe = await fileBytes(file, 384 * 1024);
    await read();
  }, api.status), field('Recipe repository', repository), field('Recipe commit', commit), choicesBox, status);
  return { node: box, document: () => document, value: () => document && /^[a-f0-9]{40}$/.test(commit.value.trim()) && repository.value.trim()
    ? { plugin, recipe, source: { repository: repository.value.trim(), commit: commit.value.trim() }, choices } : null };
}

// A base's whole route for every chosen client, kept apart so one client's coverage says nothing about another's.
export function baseRoutes(api, clients) {
  const panel = node('details', null, 'ix-evidence-fold');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  let attempt = 0;
  const inputs = recipeInputs(api, () => {
    attempt++;
    output.replaceChildren();
    check.disabled = !inputs?.value() || !clients().length;
  });
  const check = action('Compare base routes', async () => {
    const began = ++attempt;
    output.replaceChildren(hint('Planning the base for each client…'));
    try {
      const result = await setupRequest('compare-recipe', { ...inputs.value(), scope: api.draft.scope,
        clients: clients().map(client => client.id) }, api.signal);
      if (began !== attempt || api.signal.aborted) return;
      output.replaceChildren(...(result.status === 'ok'
        ? routeCards({ ...result, routes: result.routes.filter(route => clients().some(client => client.id === route.client)) }, api)
        : [hint(setupMessage(result))]));
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('Catalog could not plan this base.'));
    }
  });
  check.disabled = true;
  panel.append(node('summary', 'Check a whole base recipe'), inputs.node, check, output);
  return panel;
}

// Core records a recipe origin only when it reproduces the plan from these exact documents.
export function recipePreparation(api, { prepare, ready, changed }) {
  const panel = node('details', null, 'ix-evidence-fold');
  const buttons = node('div', null, 'ix-buttons');
  const start = proof => {
    const recipe = inputs.value();
    if (recipe && ready()) void prepare({ recipe: { ...recipe, proof } });
  };
  const proven = action('Review with recipe proof', () => start(true), true);
  const named = action('Review naming the recipe only', () => start(false));
  function update() {
    for (const button of [proven, named, compare]) button.disabled = !inputs?.value() || !ready();
  }
  const inputs = recipeInputs(api, () => {
    changed();
    routes.replaceChildren();
    update();
  });
  const routes = node('div', null, 'ix-stack');
  routes.setAttribute('role', 'status');
  const compare = action('Compare routes for this recipe', async () => {
    const value = inputs.value();
    if (!value) return;
    routes.replaceChildren(hint('Planning the recipe for each client…'));
    try {
      const result = await setupRequest('compare-recipe', { ...value, scope: api.draft.scope, clients: api.draft.clients }, api.signal);
      if (api.signal.aborted) return;
      routes.replaceChildren(...(result.status === 'ok' ? routeCards(result, api) : [hint(setupMessage(result))]));
    } catch {
      if (!api.signal.aborted) routes.replaceChildren(hint('Catalog could not compare the recipe routes.'));
    }
  });
  buttons.append(proven, named, compare);
  panel.append(node('summary', 'Set up from a recipe'), inputs.node, buttons, routes);
  update();
  return { node: panel, update };
}

export function reviewFacts({ review, members, affected }) {
  const origin = review.origin;
  const proven = origin && typeof origin === 'object' ? origin.recipe : null;
  return [
    ['Affected scope', affected && (affected.scope === 'user' ? 'User' : 'Project') + ' · ' + affected.root],
    ['Reaches', affected?.reach],
    ['Claimed for project', affected?.claimedFor],
    ['Already claimed by', affected?.existingClaims?.length ? [...new Set(affected.existingClaims.map(claim =>
      [claim.cli, claim.project].filter(Boolean).join(' · ')))].join(', ') : affected?.scope === 'user' ? 'No other project' : null],
    ['Recorded origin', proven ? ['Core proved', proven.id, proven.sha256, proven.repository, proven.commit].join(' · ')
      : typeof origin === 'string' ? origin : null],
    ['Origin note', review.originNote],
    ['Recipe named by the plan', review.plan?.recipe?.id],
    ['Required by the recipe', members?.required.join(', ')],
    ['Selected from its choices', members && (members.selected.join(', ') || 'None')],
  ];
}

export function originRow(entry) {
  const recipe = entry.origin && typeof entry.origin === 'object' ? entry.origin.recipe : null;
  return ['Recorded origin', recipe ? [recipe.id, recipe.sha256, recipe.repository, recipe.commit].join(' · ') : entry.origin];
}
