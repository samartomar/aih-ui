import { action, facts, field, hint, input, node, section } from './dom.js';
import { planResult } from './setup-plan.js';
import { setupMessage, setupRequest } from './setup-host.js';

const exact = /^[a-f0-9]{64}\/.+$/;
const signature = items => JSON.stringify(items.map(item => item.id).sort());

export function initialInputState() {
  return { privateValues: new Map(), plans: new Map(), events: new EventTarget() };
}

export function checkedOrdinaryValues(value, items) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid setup inputs.');
  const available = new Map(items.map(item => [item.id, item]));
  return Object.fromEntries(Object.entries(value).flatMap(([id, entry]) => {
    if (!exact.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error('Invalid setup input item.');
    const definitions = available.get(id)?.inputDefinitions ?? [];
    const allowed = new Set(definitions.filter(input => !input.secret).map(input => input.name));
    const selection = Object.entries(entry).filter(([name, value]) => allowed.has(name) && typeof value === 'string' && value.length <= 4096);
    return selection.length ? [[id, Object.fromEntries(selection)]] : [];
  }));
}

function declarations(items) {
  return items.filter(item => item.inputDefinitions?.length)
    .map(({ id, itemId, title, inputDefinitions }) => ({ id, itemId, title, inputs: inputDefinitions }));
}

function values(secret, rows, readValue) {
  return Object.fromEntries(rows.flatMap(item => {
    const inputs = item.inputs.filter(input => input.secret === secret && input.destinations?.length !== 0)
      .flatMap(input => {
        const value = readValue(item.id, input);
        return typeof value === 'string' && value !== '' ? [[input.name, value]] : [];
      });
    return inputs.length ? [[item.itemId, Object.fromEntries(inputs)]] : [];
  }));
}

export function inputHandling(draft, change, state) {
  const stored = (id, input) => input.secret ? state.privateValues.get(id)?.get(input.name)
    : Object.hasOwn(draft.inputValues[id] ?? {}, input.name) ? draft.inputValues[id][input.name] : undefined;
  return {
    setupInputEvents: state.events,
    setupInputValue: stored,
    setSetupInput(id, input, value) {
      if (input.secret) {
        if (!state.privateValues.has(id)) state.privateValues.set(id, new Map());
        state.privateValues.get(id).set(input.name, value);
      } else {
        change('inputValues', { ...draft.inputValues, [id]: { ...draft.inputValues[id], [input.name]: value } });
      }
      state.events.dispatchEvent(new Event('change'));
    },
    selectionInputs(items, client) {
      const plan = state.plans.get(client);
      const rows = plan?.signature === signature(items) ? plan.requirements : declarations(items);
      return { inputs: values(false, rows, stored), privateInputs: values(true, rows, stored) };
    },
    rememberSetupPlan(items, client, requirements) {
      state.plans.set(client, { signature: signature(items), requirements });
    },
  };
}

export function setupInputsPanel(api, items, clients) {
  const panel = node('details', null, 'ix-evidence-fold');
  const select = node('select');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  for (const client of clients) select.append(new Option(client.name, client.id));
  let attempt = 0;
  const check = action('Read settings and destinations', async () => {
    const began = ++attempt;
    const client = clients.find(entry => entry.id === select.value);
    if (!client) return;
    const selected = api.itemsForClient(items, client.id);
    if (!selected.length) {
      output.replaceChildren(hint('Choose Catalog content or starting framework members for this target.'));
      return;
    }
    check.disabled = true;
    output.replaceChildren(hint('Checking the selected Catalog plan…'));
    try {
      const result = await setupRequest('preview-selections', { ids: selected.map(item => item.id),
        client: client.id, scope: api.draft.scope }, api.signal);
      if (began !== attempt || api.signal.aborted) return;
      if (!Array.isArray(result.inputRequirements)) {
        output.replaceChildren(hint(setupMessage(result)));
        return;
      }
      api.rememberSetupPlan(selected, client.id, result.inputRequirements);
      output.replaceChildren(hint(result.inputRequirements.length ? 'Review each value before preparing the Core changes. Private values stay in this session.'
        : 'No settings were declared for this selection.'));
      for (const entry of result.dependencies ?? []) output.append(section(entry.title + ' · needed items',
        facts(entry.needs.map(({ id, selected }) => [id, selected ? 'Selected' : 'Not selected']))));
      for (const entry of result.inputRequirements) {
        const group = section(entry.title);
        for (const definition of entry.inputs) {
          const label = definition.name + (definition.secret ? ' · private' : '');
          const progress = hint('');
          const control = input(api.setupInputValue(entry.id, definition), value => {
            api.setSetupInput(entry.id, definition, value);
            progress.textContent = state();
          });
          control.type = definition.secret ? 'password' : 'text';
          control.autocomplete = 'off';
          control.maxLength = 4096;
          if (!definition.destinations?.length) control.disabled = true;
          function state() {
            if (!definition.destinations?.length) return 'The plan declares no destination for this input.';
            if (control.value) return definition.secret ? 'Private value entered' : 'Value entered';
            if (definition.hasDefault) return 'Catalog supplies a default';
            return definition.required ? 'Required value missing' : 'Optional value omitted';
          }
          progress.textContent = state();
          group.append(field(label, control), hint(definition.description), progress, facts(
            (definition.destinations ?? []).map(({ root, path, at }) => ['Destination', [root, path, JSON.stringify(at)].filter(Boolean).join(' · ')])));
        }
        output.append(group);
      }
      output.append(planResult(client, result));
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('The Catalog settings could not be read.'));
    } finally {
      if (began === attempt) check.disabled = false;
    }
  });
  check.disabled = !clients.length;
  select.addEventListener('change', () => {
    attempt++;
    check.disabled = false;
    output.replaceChildren();
  });
  panel.append(node('summary', 'Review settings and placements'), field('Settings for target', select), check, output);
  return panel;
}
