import { sourceFacts } from './policy-decisions.js';
import { action, checkbox, downloadJson, facts, field, hint, node, section } from './dom.js';
import { originRow, recipePreparation, reviewFacts } from './recipe-setup.js';

import { planFindings, reviewEffects } from './operation-review.js';
import { planPreview, simulatedExample } from './plan-preview.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const note = result => result.reason ?? result.code ?? result.status;
const diagnostics = result => (result.diagnostics ?? []).map(entry => hint([entry.path, entry.message ?? entry.reason ?? entry.code].filter(Boolean).join(' · ')));

export function projectPreparation(host, api, sharedItems, clients, enterprise = false) {
  const source = enterprise ? api.published.source : undefined;
  const endpoint = enterprise ? '/api/approved-enterprise' : '/api/approved-personal';
  const session = crypto.randomUUID();
  const selectedClient = node('select');
  for (const client of clients) selectedClient.append(new Option(client.name, client.id));
  const status = hint('');
  status.setAttribute('role', 'status');
  const projectInfo = node('div');
  const output = node('div', null, 'ix-stack');
  const installedOutput = node('div', null, 'ix-stack');
  const nativeOutput = node('div', null, 'ix-stack');
  const eligibility = hint('');
  let project, confirmed = false, working = false, active, recipe, intentRevision = 0;
  const eligible = api.published?.selection;
  const files = enterprise && eligible.allowPersonal ? api.draft.files : [];
  const scope = api.draft.scope ?? 'project';
  const preview = planPreview(api, sharedItems, clients, { changed: () => reset() });
  const acquisition = checkbox('Allow fetching the pinned source files at their recorded revision', false, () => reset());

  const requestedItems = () => new Set([...sharedItems.map(item => item.id), ...(api.draft.baseItems?.[selectedClient.value] ?? [])]);
  const items = () => api.itemsForClient?.(sharedItems, selectedClient.value) ?? sharedItems.filter(item =>
    !enterprise || eligible.itemClients?.[item.id]?.includes(selectedClient.value));

  async function post(path, body, detached = false) {
    const response = await fetch(endpoint + path, {
      method: 'POST', ...(detached ? { keepalive: true } : path !== '-prepare' && { signal: api.signal }),
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify(body),
    });
    return response.json();
  }

  function binding(result) {
    return { id: result.id, reviewDigest: result.review.reviewDigest };
  }

  async function invalidate(detached = false) {
    const previous = active;
    active = undefined;
    if (previous) return post('-cancel', binding(previous), detached).catch(() => undefined);
  }

  const confirmation = checkbox('Use this project folder', false, value => {
    confirmed = value;
    reset();
  });
  const confirmInput = confirmation.querySelector('input');
  const catalog = action(enterprise ? 'Prepare Catalog selection' : 'Prepare selected Catalog files',
    () => prepare({ items: items() }), true);
  const organization = action('Prepare organization files', () => prepare({ organizationFiles: true }));
  const personal = action('Prepare personal files', () => prepare({ files }));
  const check = action('Check installed files and ownership', readInstalled);
  const checkNative = action('Check native client loading', readNative);
  const scopePicker = node('select');
  scopePicker.append(new Option('Project', 'project'), new Option('User', 'user'));
  scopePicker.value = scope;
  scopePicker.addEventListener('change', () => { installedOutput.replaceChildren(); });

  function update() {
    const ready = Boolean(project && confirmed && selectedClient.value && !working);
    const exact = items();
    const missing = sharedItems.length !== api.draft.items.length || exact.length !== requestedItems().size;
    eligibility.textContent = scope !== 'project' ? 'This setup selects user scope. Core’s review names the account folder it changes and every project that shares it.'
      : missing ? 'One or more selected Catalog items are unavailable for this CLI.' : '';
    catalog.disabled = !ready || missing || !exact.length;
    personal.disabled = !ready || scope !== 'project' || !files.length || !eligible?.personalClients?.includes(selectedClient.value);
    organization.disabled = !ready || scope !== 'project' || !eligible?.files.some(file => file.clients?.includes(selectedClient.value));
    check.disabled = !project || !confirmed || working;
    checkNative.disabled = !ready;
    selectedClient.disabled = working;
    confirmInput.disabled = working;
    recipe?.update();
  }

  function reset() {
    intentRevision++;
    output.replaceChildren();
    installedOutput.replaceChildren();
    nativeOutput.replaceChildren();
    status.textContent = '';
    void invalidate();
    update();
  }
  selectedClient.addEventListener('change', reset);
  api.setupInputEvents?.addEventListener('change', () => {
    const reviewed = active;
    reset();
    if (reviewed) status.textContent = 'A setting changed, so this review is stale. Prepare the changes again.';
  }, { signal: api.signal });
  api.signal.addEventListener('abort', () => { void invalidate(true); }, { once: true });

  async function prepare(options) {
    const chosen = options.items ?? [];
    if (working) return;
    const client = selectedClient.value;
    const preparedAt = intentRevision;
    const values = options.operation === 'remove' ? {} : api.selectionInputs?.(chosen, client);
    working = true;
    update();
    output.replaceChildren();
    status.textContent = '';
    try {
      await invalidate();
      const placement = options.organizationFiles || options.files?.length || options.operation === 'remove' ? {} : preview.options();
      const result = await post('-prepare', { ...placement, acquire: acquisition.querySelector('input').checked, ...options, ...values, items: chosen.map(item => item.id),
        files: options.files ?? [], client, binding: project, scope, source });
      if (api.signal.aborted || preparedAt !== intentRevision) {
        if (result.id && result.review?.reviewDigest) void post('-cancel', binding(result), true).catch(() => undefined);
        return;
      }
      if (result.review) {
        const review = result.review;
        const details = node('details');
        details.append(node('summary', 'Open the full Core review'), node('pre', JSON.stringify(review, null, 2)));
        output.append(facts([['Project folder', result.project ?? project], ['CLI target', client], ['Scope', scope],
          ['GitHub commit', result.source?.commitSha],
          ...(enterprise ? sourceFacts('Policy source at Prepare', result.source) : []), ['Core review digest', review.reviewDigest],
          ['Catalog data commit', review.plan?.data?.commit], ...reviewFacts(result)]));
        if (review.steps?.length) output.append(node('h4', 'Core reviewed changes'),
          list(review.steps.map(step => (step.sentence ?? [step.op, step.path].filter(Boolean).join(' ')) +
            (step.effect === 'already-satisfied' ? ' · already satisfied, nothing to write' : ''))));
        if (result.entries?.length) {
          const effects = result.entries.flatMap(entry => (entry.members ?? []).map(member => [member.action, member.path].filter(Boolean).join(' · ')));
          if (effects.length) output.append(list(effects));
        }
        output.append(...reviewEffects(result), details);
      } else output.append(...reviewEffects(result));
      if (result.plan) output.append(...planFindings(result.plan));
      for (const entry of result.entries ?? []) for (const choice of entry.choices ?? []) {
        output.append(action(choice === 'switch-off' ? 'Review switching off this item' : 'Review removing the whole plugin',
          () => prepare({ ...options, removalChoice: choice })));
      }
      output.append(...diagnostics(result));
      if (result.status === 'blocked' && result.review?.conflicts?.length) {
        showConflicts(result.review.conflicts, options);
      }
      if (!result.id || !['ready', 'partial'].includes(result.status) || !result.review?.reviewDigest) {
        status.textContent = note(result);
        return;
      }
      active = result;
      showApproval(result, () => options.operation === 'remove' || options.recipe ? {} : api.selectionInputs?.(chosen, client));
      status.textContent = result.status === 'partial'
        ? 'Core prepared a partial change. Review the skipped effects before deciding.' : 'Core prepared the changes for your review.';
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { working = false; update(); }
  }

  function showConflicts(conflicts, options) {
    const rows = conflicts.map(conflict => {
      const choices = node('select');
      choices.append(new Option('Choose a resolution', ''));
      for (const choice of conflict.choices ?? []) {
        choices.append(new Option({ replace: 'Replace and retain the original', adopt: 'Adopt these matching bytes', skip: 'Skip this effect' }[choice] ?? choice, choice));
      }
      const summary = [conflict.target, conflict.key, conflict.reason].filter(Boolean).join(' · ');
      const existing = node('details');
      existing.append(node('summary', 'Inspect the current value'), node('pre', typeof conflict.existing === 'string'
        ? conflict.existing : JSON.stringify(conflict.existing ?? null, null, 2)));
      output.append(section(summary, ...(conflict.choices?.length ? [field('Conflict resolution', choices)] : []), existing));
      return { conflict, choices };
    });
    if (rows.some(row => row.conflict.choices?.length)) output.append(action('Prepare with these resolutions', () => {
      const resolutions = rows.filter(row => row.choices.value).map(({ conflict, choices }) => ({
        managementId: conflict.managementId, step: conflict.step, choice: choices.value, observedSha256: conflict.observedSha256,
      }));
      if (!resolutions.length) { status.textContent = 'Choose a resolution for a conflict.'; return; }
      void prepare({ ...options, resolutions });
    }));
  }

  function showApproval(result, currentValues) {
    if (scope !== 'project') {
      output.append(section(null, hint('User-scope changes can be reviewed here. This host applies project changes only.'), action('Cancel review', async () => {
        if (active !== result || working) return;
        await invalidate();
        output.replaceChildren();
        status.textContent = 'Review cancelled. No changes were applied.';
      })));
      return;
    }
    const apply = action(enterprise ? 'Apply reviewed Enterprise changes' : 'Apply reviewed project files', async () => {
      if (active !== result || working) return;
      active = undefined;
      working = true;
      update();
      for (const control of controls.querySelectorAll('input, button')) control.disabled = true;
      status.textContent = '';
      try {
        const outcome = await post('-apply', { ...binding(result), ...currentValues(), confirmed: true, ...(result.status === 'partial' && { allowPartial: true }) });
        if (api.signal.aborted) return;
        status.textContent = outcome.status === 'applied'
          ? outcome.fileState === 'match' ? 'Core applied the change and matched the reviewed files.' : 'Core completed the reviewed operation.'
          : note(outcome);
        output.append(facts([['Core outcome', outcome.status], ['File check', outcome.fileState], ['Run receipt', outcome.runId],
          ['Changed since review', outcome.changed],
          ...(enterprise ? sourceFacts('Policy source at Apply', outcome.source) : [])]), ...diagnostics(outcome));
        if (outcome.runId) {
          output.append(action('Save Core run result', () => downloadJson('workbench-run-result.json', outcome)));
        }
        if (outcome.steps?.some(step => step.application)) output.append(node('h4', 'Step outcomes'),
          list(outcome.steps.map(step => ['Step ' + step.step, step.application, step.verification?.status].filter(Boolean).join(' · '))));
        if (outcome.members?.length) output.append(list(outcome.members.map(member =>
          [member.path, member.outcome ?? member.application, member.check].filter(Boolean).join(' · '))));
      } catch (error) {
        if (!api.signal.aborted) status.textContent = error.message;
      } finally { working = false; update(); }
    }, true);
    apply.disabled = true;
    const cancel = action('Cancel review', async () => {
      if (active !== result || working) return;
      for (const control of controls.querySelectorAll('input, button')) control.disabled = true;
      const outcome = await invalidate();
      output.replaceChildren();
      status.textContent = outcome?.status === 'cancelled' ? 'Review cancelled. No changes were applied.'
        : 'Review closed. Core cancellation could not be confirmed.';
    });
    const approval = checkbox(result.status === 'partial' ? 'I approve the changes shown in this partial review'
      : enterprise ? 'I reviewed and approve these project changes' : 'I reviewed this change and approve writing these project files',
    false, value => { apply.disabled = !value; });
    const controls = section(null, approval, apply, cancel);
    output.append(controls);
  }

  async function readInstalled() {
    const selectedScope = scopePicker.value;
    const client = selectedClient.value;
    check.disabled = true;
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
        details.append(node('summary', entry.managementId + ' · ' + (entry.installState ?? 'Unknown install state')),
          facts([['Catalog data commit', entry.data?.commit], ['Last run', entry.lastRun?.runId],
            ['Client claims', entry.clis?.join(', ')], ['Claiming projects', entry.claims?.map(claim => [claim.cli, claim.project].filter(Boolean).join(' · ')).join(', ')],
            ['Run outcome', entry.lastRun?.outcome], originRow(entry)]),
          list((entry.members ?? []).map(member => [member.path, member.state, member.linkType, member.clis?.join(', ')].filter(Boolean).join(' · '))));
        const plugin = entry.localPlugin ?? entry.plugins?.[0];
        if (plugin) details.append(hint('Plugin members: ' + (plugin.contains?.join(', ') ?? plugin.files?.join(', '))));
        if (entry.switchOff) details.append(hint(entry.switchOff.name + ' is switched off. Removing this entry turns it back on.'));
        if (scope === selectedScope && (entry.switchOff?.cli === client || entry.managementId.startsWith('project-instructions-') ||
          entry.claims?.some(owner => owner.cli === client && owner.project === inventory.project))) {
          for (const item of plugin?.contains ?? []) details.append(action('Review removing ' + item,
            () => prepare({ operation: 'remove', managementId: entry.managementId, item })));
          details.append(action('Review removal for this CLI', () => prepare({ operation: 'remove', managementId: entry.managementId })));
          const replacement = items().filter(item => entry.items?.includes(item.itemId));
          if (replacement.length) details.append(action('Review update from the selected Catalog input',
            () => prepare({ operation: 'update', managementId: entry.managementId, items: replacement })));
        }
        installedOutput.append(details);
      }
    } catch (error) {
      if (!api.signal.aborted) installedOutput.append(hint(error.message));
    } finally { update(); }
  }

  async function readNative() {
    if (working) return;
    working = true;
    update();
    nativeOutput.replaceChildren();
    try {
      const result = await post('-observe-native', { client: selectedClient.value, binding: project, source });
      if (api.signal.aborted) return;
      nativeOutput.append(facts([['Loading observation', result.status], ['Proof scope', result.scope],
        ['Host platform', result.host && result.host.os + ' ' + result.host.arch],
        ['Hooks', result.hooks], ['MCP', result.mcp],
        ['Model turn', result.modelTurnRequested === false ? 'No model turn requested' : null]]));
      if (result.reason) nativeOutput.append(hint(result.reason));
      for (const definition of result.definitions ?? []) nativeOutput.append(hint(
        [definition.id, definition.state, definition.clientVersions?.join(', ')].filter(Boolean).join(' · ')));
      if (result.status === 'observed') {
        nativeOutput.append(list(result.plugins.map(plugin => [plugin.name, plugin.source].filter(Boolean).join(' · '))));
        if (result.managedPlugins?.length) nativeOutput.append(list(result.managedPlugins.map(plugin =>
          [plugin.managementId, plugin.status].join(' · '))));
        else nativeOutput.append(hint('No managed plugin folder was tied to this loading observation.'));
        nativeOutput.append(hint('First-task evidence is unavailable for this check.'));
      }
      status.textContent = 'Native client check finished.';
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { working = false; update(); }
  }

  confirmation.hidden = true;
  const controls = node('div', null, 'ix-buttons');
  controls.append(catalog);
  if (eligible?.files.length) controls.append(organization);
  if (enterprise && eligible.allowPersonal) controls.append(personal);
  recipe = recipePreparation(api, { prepare, ready: () => Boolean(project && confirmed && selectedClient.value && !working), changed: reset });
  host.append(preview.node, section(enterprise ? 'Apply organization setup' : 'Prepare project files',
    projectInfo, field('CLI target', selectedClient), eligibility, confirmation, acquisition, controls, recipe.node, status, output),
  simulatedExample(),
  section('Installed files and ownership', field('Check scope', scopePicker), check, installedOutput),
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
