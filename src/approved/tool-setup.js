import { action, checkbox, downloadJson, facts, field, hint, input, link, node, section } from './dom.js';
import { recipeDocuments } from './tool-documents.js';
import { instructionsEditor } from './instructions-editor.js';
import { planResult } from './setup-plan.js';
import { renderSharedAndSpecific, renderToolReview } from './tool-review.js';

const platforms = {
  'windows-x64': 'Windows · x64', 'windows-arm64': 'Windows · Arm64',
  'darwin-arm64': 'macOS · Apple silicon', 'darwin-x64': 'macOS · Intel',
  'linux-x64': 'Linux · x64', 'linux-arm64': 'Linux · Arm64',
};

export function selectedToolRecipes(items, exclusions = []) {
  return items.filter(item => item.kind === 'ai-setup' && !exclusions.includes(item.id));
}

// Under an organization policy, a recipe is offered only for the CLI targets that policy permits it for.
export function recipePermitted(data, item, client) {
  return !data.itemClients || data.itemClients[item.id]?.includes(client) === true;
}

// Without chosen targets, a recipe is offered only when no organization policy restricts it.
export function offeredToolRecipes(data, clients) {
  const targets = clients.length ? clients : [null];
  return selectedToolRecipes(data.items).filter(item => targets.some(client => recipePermitted(data, item, client)));
}

function setupQuery(ids, client, platform, upstream) {
  const query = new URLSearchParams({ client, platform });
  for (const id of ids) query.append('item', id);
  for (const id of upstream) query.append('upstream', id);
  return query;
}

async function previewSetup(ids, client, platform, upstream = []) {
  const response = await fetch('/api/approved-tool-plan?' + setupQuery(ids, client, platform, upstream));
  if (response.headers.get('content-type')?.includes('application/json')) return response.json();
  return { status: 'unavailable', reason: 'A pinned Catalog recipe source is required to preview tool setup.' };
}

async function readHostCheck(ids, client, platform, upstream) {
  const response = await fetch('/api/approved-tool-host-check?' + setupQuery(ids, client, platform, upstream));
  return response.json();
}

// What a draft reset changes (this browser's choices) next to what changing installed files would change (the project).
function resetImpact(api, selection) {
  const box = section('Reset and undo');
  const draftNote = hint('');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const check = action('Check installed files', async () => {
    check.disabled = true;
    output.replaceChildren(hint('Reading Core’s inventory for this project…'));
    try {
      const response = await fetch((api.role === 'enterprise' ? '/api/approved-enterprise' : '/api/approved-personal') + '-inventory?scope=project');
      const inventory = await response.json();
      if (inventory.status !== 'ready') {
        output.replaceChildren(hint(inventory.reason ?? 'Core could not read the installed files.'));
        return;
      }
      const members = inventory.entries.flatMap(entry => (entry.members ?? []).map(member => member.path)).filter(Boolean);
      output.replaceChildren(facts([
        ['Installed in this project', inventory.entries.length ? inventory.entries.length + ' Core-managed entries · ' + members.length + ' files' : 'No Core-managed entries'],
        ['Core observation', inventory.observation],
      ]), hint('Resetting the draft leaves these files and Core’s records exactly as they are.'));
    } catch {
      output.replaceChildren(hint('Core could not read the installed files.'));
    } finally {
      check.disabled = false;
    }
  });
  box.append(draftNote,
    hint('Reset draft (at the foot of this page) clears every setup choice kept in this browser: tools, CLI targets, instructions and files. It does not change project files or Core’s records. Undo reset restores the cleared draft.'),
    hint('To change files that are already installed, review a removal or update in Preview and verify. That is the only route that changes installed files.'),
    check, output);
  return { box, update() {
    const { tools, chosenTools, targets, chosenTargets, platform, upstream } = selection();
    draftNote.textContent = 'Your draft keeps ' + chosenTools + ' of ' + tools + ' tools and ' + chosenTargets + ' of ' + targets +
      ' CLI targets for ' + platform + (upstream ? ', with ' + upstream + ' upstream installer' + (upstream === 1 ? '' : 's') : '') +
      '. Untick one tool or CLI target to undo only that choice; the others stay.';
  } };
}

export function renderToolSetup(host, api) {
  const { draft, data, change } = api;
  const guide = checkbox('Include AIH Guides', draft.guides !== 'excluded',
    checked => change('guides', checked ? 'included' : 'excluded'));
  const instructions = input(draft.instructions, value => change('instructions', value), true);
  const guides = section('Guides and supporting instructions', guide,
    field('Supporting instructions', instructions),
    instructionsEditor(api, instructions, data.clients.filter(client => draft.clients.includes(client.id))),
    checkbox('Allow suggested updates to these instructions', draft.instructionUpdates === 'allowed',
      checked => change('instructionUpdates', checked ? 'allowed' : 'review')));
  host.append(guides);

  const recipes = offeredToolRecipes(data, draft.clients);
  if (!recipes.length) {
    const forTargets = api.role === 'enterprise' && selectedToolRecipes(data.items).length;
    const reason = forTargets ? 'The organization policy permits no Tool Setup recipes for the selected CLI targets.'
      : api.role === 'enterprise' ? 'The current organization selection offers no Tool Setup recipes.'
      : 'No Tool Setup recipes are available from the connected Catalog.';
    host.append(section('Tool Setup', hint(reason), ...(forTargets ? [link('Choose CLI targets', api.route('clients'))] : [])), recipeDocuments(api));
    return;
  }
  const choices = node('fieldset', null, 'ix-tool-list');
  choices.append(node('legend', 'Pick tools'));
  const selected = () => selectedToolRecipes(recipes, draft.toolExclusions);
  const titles = new Map(recipes.map(item => [item.itemId, item.frameworkName ?? item.title]));
  // An upstream installer is used only when chosen here, for a tool that is also selected.
  const upstream = () => selected().filter(item => item.upstreamInstaller && draft.toolUpstream?.includes(item.itemId)).map(item => item.itemId);
  const installerControls = new Map();
  for (const item of recipes) {
    const card = node('div', null, 'ix-tool-card');
    card.append(checkbox(item.frameworkName ?? item.title, selected().includes(item), checked => {
      const exclusions = new Set(draft.toolExclusions);
      if (checked) exclusions.delete(item.id);
      else exclusions.add(item.id);
      change('toolExclusions', [...exclusions]);
      invalidate();
    }));
    if (item.description) card.append(hint(item.description));
    if (item.upstreamInstaller) {
      const control = checkbox('Use its upstream installer instead of Core acquisition · ' + item.upstreamInstaller.join(' '),
        draft.toolUpstream?.includes(item.itemId) === true, checked => {
          const chosen = new Set(draft.toolUpstream ?? []);
          if (checked) chosen.add(item.itemId);
          else chosen.delete(item.itemId);
          change('toolUpstream', [...chosen]);
          invalidate();
        });
      installerControls.set(item, control);
      card.append(control, hint('Off by default. The installer runs only after its own reviewed approval, and Core does not manage what it writes.'));
    }
    choices.append(card);
  }

  const clients = data.clients.filter(client => draft.clients.includes(client.id));
  const targets = () => clients.filter(client => !draft.toolClientExclusions?.includes(client.id));
  const targetChoices = node('fieldset', null, 'ix-tool-list');
  targetChoices.append(node('legend', 'CLI targets'));
  for (const client of clients) {
    targetChoices.append(checkbox(client.name, targets().includes(client), checked => {
      const exclusions = new Set(draft.toolClientExclusions);
      if (checked) exclusions.delete(client.id);
      else exclusions.add(client.id);
      change('toolClientExclusions', [...exclusions]);
      invalidate();
    }));
  }
  const platform = node('select');
  for (const [id, name] of Object.entries(platforms)) platform.add(new Option(name, id));
  platform.value = Object.hasOwn(platforms, draft.toolPlatform) ? draft.toolPlatform : 'windows-x64';
  platform.addEventListener('change', () => {
    change('toolPlatform', platform.value);
    invalidate();
  });
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  let revision = 0;
  const impact = resetImpact(api, () => ({ tools: recipes.length, chosenTools: selected().length, targets: clients.length,
    chosenTargets: targets().length, platform: platforms[platform.value] ?? platform.value, upstream: upstream().length }));
  const preview = action('Preview setup', async () => {
    const began = ++revision;
    const ids = selected().map(item => item.id);
    const chosenUpstream = upstream();
    const targetPlatform = platform.value;
    preview.disabled = true;
    status.textContent = 'Reading the pinned Catalog preview…';
    output.replaceChildren();
    try {
      const results = await Promise.all(targets().map(async client => {
        const permitted = selected().filter(item => recipePermitted(data, item, client.id));
        const allowed = chosenUpstream.filter(itemId => permitted.some(item => item.itemId === itemId));
        return { client, permitted: permitted.map(item => item.id), upstream: allowed,
          result: permitted.length ? await previewSetup(permitted.map(item => item.id), client.id, targetPlatform, allowed)
            : { status: 'unavailable', reason: 'The organization policy does not permit the selected tools for this CLI.' } };
      }));
      if (revision !== began || !host.isConnected) return;
      status.textContent = 'Review the proposed project changes for each CLI.';
      const shared = renderSharedAndSpecific(results);
      if (shared) output.append(shared);
      for (const { client, result, permitted, upstream: chosen } of results) {
        output.append(planResult(client, result));
        if (result.platform || result.unavailable?.length) output.append(renderToolReview(client, result, { titles,
          check: () => readHostCheck(permitted, client.id, targetPlatform, chosen) }));
        const skipped = selected().filter(item => !recipePermitted(data, item, client.id));
        if (skipped.length) output.append(hint(client.name + ' · omitted by policy: ' + skipped.map(item => item.title).join(', ')));
      }
      if (results.some(({ result }) => result.source)) {
        output.append(action('Export tool setup preview', () => downloadJson('aih-tool-setup-preview.json', {
          format: 'aih-tool-setup-preview/1', platform: targetPlatform, execution: 'preview-only', recipeIds: ids,
          ...(chosenUpstream.length && { upstreamInstallers: chosenUpstream }),
          results: results.map(({ client, result }) => ({ client, result })),
        })));
      }
    } catch {
      if (revision === began) status.textContent = 'The pinned Catalog preview could not be read.';
    } finally {
      if (revision === began) preview.disabled = false;
    }
  }, true);

  function invalidate() {
    revision++;
    output.replaceChildren();
    status.textContent = !selected().length ? 'Choose a tool to preview its setup.'
      : !targets().length ? 'Choose a CLI target to preview its setup.' : '';
    preview.disabled = !targets().length || !selected().length;
    for (const [item, control] of installerControls) control.querySelector('input').disabled = !selected().includes(item);
    impact.update();
  }
  invalidate();
  host.append(section('Tool Setup', choices,
    field('Target platform', platform),
    clients.length ? targetChoices : link('Choose CLI targets', api.route('clients')),
    preview, status, output), impact.box, recipeDocuments(api));
}
