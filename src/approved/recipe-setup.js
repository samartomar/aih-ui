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

const documentLabels = { plugin: 'Recipe plugin.json', recipe: 'Recipe recipe.json', repository: 'Recipe repository', commit: 'Recipe commit' };

// Opens one recipe's two documents, its declared source and its choices. Nothing is stored in the browser.
// `automatic` reads the documents as soon as both are chosen; otherwise the page asks with `read`.
export function recipeInputs(api, changed, { labels = documentLabels, automatic = true } = {}) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const choicesBox = node('div', null, 'ix-stack');
  const repository = input('', () => changed());
  repository.type = 'url';
  const commit = input('', () => changed());
  commit.maxLength = 40;
  let plugin, recipe, choices = {}, document, attempt = 0;
  const source = () => ({ repository: repository.value.trim(), commit: commit.value.trim() });
  // Null when a newer document or page state replaced this read.
  async function read(extra = {}) {
    const began = ++attempt;
    const checked = await setupRequest('inspect-recipe', { recipe, plugin, ...extra }, api.signal)
      .catch(() => ({ status: 'unavailable', reason: 'Catalog could not read the recipe.' }));
    if (began !== attempt || api.signal.aborted) return null;
    if (checked.status === 'ok' && document?.sha256 !== checked.sha256) {
      choices = {};
      choicesBox.replaceChildren(...(checked.recipe.options ?? []).map(choiceList));
    }
    if (checked.status === 'ok') document = checked;
    return checked;
  }
  function choiceList(option) {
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
    return group;
  }
  async function replaced() {
    attempt++;
    document = undefined;
    choices = {};
    choicesBox.replaceChildren();
    status.textContent = '';
    changed('documents');
    if (!automatic || !plugin || !recipe) return;
    const checked = await read();
    if (!checked) return;
    status.textContent = checked.status === 'ok' ? [checked.recipe.id, checked.recipe.kind, checked.sha256].join(' · ') : setupMessage(checked);
    changed();
  }
  const files = [fileField(labels.plugin, '.json,application/json', async file => {
    plugin = await fileBytes(file, 64 * 1024);
    await replaced();
  }, api.status), fileField(labels.recipe, '.json,application/json', async file => {
    recipe = await fileBytes(file, 384 * 1024);
    await replaced();
  }, api.status)];
  const origin = [field(labels.repository, repository), field(labels.commit, commit)];
  return { files, origin, choices: choicesBox, nodes: [...files, ...origin, choicesBox, status], read, chosen: () => Boolean(plugin && recipe),
    cancel() { attempt++; },
    documents: () => ({ plugin, recipe, source: source(), choices }),
    value: () => document && /^[a-f0-9]{40}$/.test(source().commit) && source().repository ? { plugin, recipe, source: source(), choices } : null };
}

// The same documents planned for each client, kept apart so one client's coverage says nothing about another's.
export function routeComparison(api, { label, documents, clients, output, shown = routes => routes }) {
  let attempt = 0;
  const button = action(label, async () => {
    const value = documents();
    if (!value) return;
    const began = ++attempt;
    output.replaceChildren(hint('Planning the recipe for each client…'));
    try {
      const result = await setupRequest('compare-recipe', { ...value, scope: api.draft.scope, clients: clients() }, api.signal);
      if (began !== attempt || api.signal.aborted) return;
      output.replaceChildren(...(result.status === 'ok' ? routeCards({ ...result, routes: shown(result.routes) }, api) : [hint(setupMessage(result))]));
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('Catalog could not compare the recipe routes.'));
    }
  });
  return { button, clear() { attempt++; output.replaceChildren(); } };
}

// A base's whole route for every chosen client.
export function baseRoutes(api, clients) {
  const panel = node('details', null, 'ix-evidence-fold');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const inputs = recipeInputs(api, () => {
    compare.clear();
    compare.button.disabled = !inputs.value() || !clients().length;
  });
  const compare = routeComparison(api, { label: 'Compare base routes', documents: () => inputs.value(), output,
    clients: () => clients().map(client => client.id), shown: routes => routes.filter(route => clients().some(client => client.id === route.client)) });
  compare.button.disabled = true;
  panel.append(node('summary', 'Check a whole base recipe'), ...inputs.nodes, compare.button, output);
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
  const routes = node('div', null, 'ix-stack');
  routes.setAttribute('role', 'status');
  const inputs = recipeInputs(api, () => {
    changed();
    compare.clear();
    update();
  });
  const compare = routeComparison(api, { label: 'Compare routes for this recipe', documents: () => inputs.value(), output: routes, clients: () => api.draft.clients });
  function update() {
    for (const button of [proven, named, compare.button]) button.disabled = !inputs.value() || !ready();
  }
  buttons.append(proven, named, compare.button);
  panel.append(node('summary', 'Set up from a recipe'), ...inputs.nodes, buttons, routes);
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
    ['Recipe Core reproduced', proven ? [proven.id, proven.sha256].join(' · ') : null],
    ['Declared recipe origin', proven ? [proven.repository, proven.commit, 'as entered, not checked by Core'].join(' · ') : null],
    ['Recorded origin', typeof origin === 'string' ? origin : null],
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
