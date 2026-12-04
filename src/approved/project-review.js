import { action, checkbox, facts, field, hint, node, section } from './dom.js';
import { originRow, recipePreparation } from './recipe-setup.js';
import { planPreview, simulatedExample } from './plan-preview.js';
import { diagnostics, note, reviewedChange } from './reviewed-change.js';
import { installedRecovery, installStateLabel, interruptedExplanation } from './installed-recovery.js';
import { pluginComparison, programEvidence } from './native-client.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};

export function projectPreparation(host, api, sharedItems, clients, enterprise = false) {
  const source = enterprise ? api.published.source : undefined;
  const selectedClient = node('select');
  for (const client of clients) selectedClient.append(new Option(client.name, client.id));
  const status = hint('');
  status.setAttribute('role', 'status');
  const projectInfo = node('div');
  const output = node('div', null, 'ix-stack');
  const installedOutput = node('div', null, 'ix-stack');
  const nativeOutput = node('div', null, 'ix-stack');
  const eligibility = hint('');
  let project, confirmed = false, recipe;
  const recovery = installedRecovery(api, { project: () => project, changed: () => { void readInstalled(); } });
  const eligible = api.published?.selection;
  const files = enterprise && eligible.allowPersonal ? api.draft.files : [];
  const scope = api.draft.scope ?? 'project';
  const preview = planPreview(api, sharedItems, clients, { changed: () => reset() });
  const acquisition = checkbox('Allow fetching the pinned source files at their recorded revision', false, () => reset());

  const requestedItems = () => new Set([...sharedItems.map(item => item.id), ...(api.draft.baseItems?.[selectedClient.value] ?? [])]);
  const items = () => api.itemsForClient?.(sharedItems, selectedClient.value) ?? sharedItems.filter(item =>
    !enterprise || eligible.itemClients?.[item.id]?.includes(selectedClient.value));

  const change = reviewedChange(api, { output, status, update: () => update(), request,
    labels: { ready: 'Core prepared the changes for your review.', apply: enterprise ? 'Apply reviewed Enterprise changes' : 'Apply reviewed project files',
      cancel: 'Cancel review', approve: enterprise ? 'I reviewed and approve these project changes' : 'I reviewed this change and approve writing these project files',
      applied: 'Core completed the reviewed operation.', matched: 'Core applied the change and matched the reviewed files.' } });
  const { endpoint, post, prepare } = change;

  const confirmation = checkbox('Use this project folder', false, value => {
    confirmed = value;
    reset();
  });
  const confirmInput = confirmation.querySelector('input');
  const catalog = action(enterprise ? 'Prepare Catalog selection' : 'Prepare selected Catalog files',
    () => prepare({ items: items() }), true);
  const organization = action('Prepare organization files', () => {
    const leaveOut = leftOut();
    return prepare({ organizationFiles: true, ...(leaveOut.length && { leaveOut }) });
  });
  // The published policy says which of its files a member may leave out. The host checks that again.
  const optional = new Map();
  for (const file of eligible?.files?.filter(entry => entry.allowRemoval) ?? []) optional.set(file.name, checkbox('Leave out ' + file.name, false, () => reset()));
  const offered = name => eligible.files.some(file => file.name === name && file.allowRemoval && file.clients?.includes(selectedClient.value));
  const leftOut = () => [...optional].filter(([name, box]) => offered(name) && box.querySelector('input').checked).map(([name]) => name);
  const leaveOutSection = optional.size ? section('Organization files you may leave out',
    hint('Your organization publishes these files as one set. Review the set without a file before anything changes. A file is left out for every CLI in this project. ' +
      'The choice is not kept: the next time you prepare the files, tick it again or the file is offered again.'), ...optional.values()) : null;
  const personal = action('Prepare personal files', () => prepare({ files }));
  const check = action('Check installed files and ownership', readInstalled);
  const checkNative = action('Check native client loading', readNative);
  const scopePicker = node('select');
  scopePicker.append(new Option('Project', 'project'), new Option('User', 'user'));
  scopePicker.value = scope;
  scopePicker.addEventListener('change', reset);

  function update() {
    const { working } = change;
    const ready = Boolean(project && confirmed && selectedClient.value && !working);
    const exact = items();
    const missing = sharedItems.length !== api.draft.items.length || exact.length !== requestedItems().size;
    eligibility.textContent = scope !== 'project' ? 'This setup selects user scope. Core’s review names the account folder it changes and every project that shares it.'
      : missing ? 'One or more selected Catalog items are unavailable for this CLI.' : '';
    catalog.disabled = !ready || missing || !exact.length;
    personal.disabled = !ready || scope !== 'project' || !files.length || !eligible?.personalClients?.includes(selectedClient.value);
    organization.disabled = !ready || scope !== 'project' || !eligible?.files.some(file => file.clients?.includes(selectedClient.value));
    for (const [name, box] of optional) {
      box.hidden = !offered(name);
      box.querySelector('input').disabled = working;
    }
    if (leaveOutSection) leaveOutSection.hidden = [...optional.keys()].every(name => !offered(name));
    check.disabled = !project || !confirmed || working;
    checkNative.disabled = !ready;
    selectedClient.disabled = working;
    confirmInput.disabled = working;
    recipe?.update();
  }

  function reset() {
    installedOutput.replaceChildren();
    nativeOutput.replaceChildren();
    recovery.reset();
    change.reset();
  }
  selectedClient.addEventListener('change', reset);
  api.setupInputEvents?.addEventListener('change', () => {
    const reviewed = change.reviewing;
    reset();
    if (reviewed) status.textContent = 'A setting changed, so this review is stale. Prepare the changes again.';
  }, { signal: api.signal });

  function request(options) {
    const chosen = options.items ?? [];
    const client = selectedClient.value;
    const placement = options.organizationFiles || options.files?.length || options.operation === 'remove' ? {} : preview.options();
    return { client, scope: options.scope ?? scope, values: () => options.operation === 'remove' || options.recipe ? {} : api.selectionInputs?.(chosen, client),
      body: { ...placement, acquire: acquisition.querySelector('input').checked, ...options, items: chosen.map(item => item.id),
        files: options.files ?? [], binding: project, source } };
  }

  async function readInstalled() {
    const selectedScope = scopePicker.value;
    const client = selectedClient.value;
    check.disabled = true;
    recovery.clearActions();
    installedOutput.replaceChildren();
    try {
      const response = await fetch(endpoint + '-inventory?' + new URLSearchParams({ scope: selectedScope }), { signal: api.signal, cache: 'no-store' });
      const inventory = await response.json();
      if (api.signal.aborted || !confirmed || selectedScope !== scopePicker.value || client !== selectedClient.value) return;
      if (inventory.status !== 'ready') { installedOutput.append(hint(note(inventory)), ...diagnostics(inventory)); return; }
      if (!inventory.entries.length) { installedOutput.append(hint('Core reports no installed ownership at this scope.')); return; }
      installedOutput.append(hint('Core file states and ownership are shown below. Native client loading and the first task have no observation in this check.'));
      for (const entry of inventory.entries) {
        const details = node('details');
        details.append(node('summary', entry.managementId + ' · ' + installStateLabel(entry.installState)),
          facts([['Catalog data commit', entry.data?.commit], ['Last run', entry.lastRun?.runId],
            ['Client claims', entry.clis?.join(', ')], ['Claiming projects', entry.claims?.map(claim => [claim.cli, claim.project].filter(Boolean).join(' · ')).join(', ')],
            ['Run outcome', entry.lastRun?.outcome], originRow(entry)]),
          list((entry.members ?? []).map(member => [member.path, member.state, member.linkType, member.clis?.join(', ')].filter(Boolean).join(' · '))));
        const plugin = entry.localPlugin ?? entry.plugins?.[0];
        if (plugin) details.append(hint('Plugin members: ' + (plugin.contains?.join(', ') ?? plugin.files?.join(', '))));
        if (entry.switchOff) details.append(hint(entry.switchOff.name + ' is switched off. Removing this entry turns it back on.'));
        const owns = entry.claims?.some(owner => owner.cli === client && owner.project === inventory.project);
        const codexSkill = selectedScope === 'user' && client === 'codex' && (entry.switchOff?.cli === client ||
          owns && entry.plugins?.some(plugin => plugin.cli === client && Object.keys(plugin.skills ?? {}).length));
        if (entry.installState === 'interrupted') {
          details.open = true;
          details.append(interruptedExplanation(), recovery.actions(entry, selectedScope, inventory.project));
        } else if (codexSkill || scope === selectedScope && (entry.switchOff?.cli === client || entry.managementId.startsWith('project-instructions-') || owns)) {
          for (const item of plugin?.contains ?? []) details.append(action('Review removing ' + item,
            () => prepare({ operation: 'remove', scope: selectedScope, managementId: entry.managementId, item })));
          details.append(action(entry.switchOff ? 'Review switching on ' + entry.switchOff.name : 'Review removal for this CLI',
            () => prepare({ operation: 'remove', scope: selectedScope, managementId: entry.managementId })));
          const replacement = items().filter(item => entry.items?.includes(item.itemId));
          if (scope === selectedScope && replacement.length) details.append(action('Review update from the selected Catalog input',
            () => prepare({ operation: 'update', managementId: entry.managementId, items: replacement })));
        }
        installedOutput.append(details);
      }
    } catch (error) {
      if (!api.signal.aborted) installedOutput.append(hint(error.message));
    } finally { update(); }
  }

  async function readNative() {
    if (change.working) return;
    change.hold(true);
    nativeOutput.replaceChildren();
    try {
      const result = await post('-observe-native', { client: selectedClient.value, binding: project, source });
      if (api.signal.aborted) return;
      nativeOutput.append(facts([['Loading observation', result.status], ['Proof scope', result.scope],
        ['Host platform', result.host && result.host.os + ' ' + result.host.arch],
        ['Hooks', result.hooks], ['MCP', result.mcp],
        ['Model turn', result.modelTurnRequested === false ? 'No model turn requested' : null]]),
        ...programEvidence(result.program));
      if (result.reason) nativeOutput.append(hint(result.reason));
      for (const definition of result.definitions ?? []) nativeOutput.append(hint(
        [definition.id, definition.state, definition.clientVersions?.join(', ')].filter(Boolean).join(' · ')));
      if (result.status === 'observed') {
        nativeOutput.append(list(result.plugins.map(plugin => [plugin.name, plugin.source, plugin.version].filter(Boolean).join(' · '))));
      }
      nativeOutput.append(pluginComparison(result));
      if (result.status === 'observed') nativeOutput.append(hint('First-task evidence is unavailable for this check.'));
      status.textContent = 'Native client check finished.';
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { change.hold(false); }
  }

  confirmation.hidden = true;
  const controls = node('div', null, 'ix-buttons');
  controls.append(catalog);
  if (eligible?.files.length) controls.append(organization);
  if (enterprise && eligible.allowPersonal) controls.append(personal);
  recipe = recipePreparation(api, { prepare, ready: () => Boolean(project && confirmed && selectedClient.value && !change.working), changed: reset });
  host.append(preview.node, section(enterprise ? 'Apply organization setup' : 'Prepare project files',
    projectInfo, field('CLI target', selectedClient), eligibility, confirmation, acquisition,
    ...(leaveOutSection ? [leaveOutSection] : []),
    controls, recipe.node, status, output),
  simulatedExample(),
  section('Installed files and ownership', field('Check scope', scopePicker), check, installedOutput, recovery.controls),
  section('Native client loading', checkNative, nativeOutput));
  update();
  fetch(endpoint, { signal: api.signal }).then(response => response.json()).then(result => {
    if (api.signal.aborted) return;
    if (result.status !== 'configured') { status.textContent = result.reason; return; }
    project = result.project;
    projectInfo.append(facts([['Host project folder', project]]));
    confirmation.hidden = false;
    update();
  }).catch(() => { if (!api.signal.aborted) status.textContent = 'The project binding could not be read.'; });
}
