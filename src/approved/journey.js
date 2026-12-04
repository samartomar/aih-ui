import {checkedFiles, sourceFiles} from './source-files.js';
import { action, checkbox, download, downloadJson, facts, field, fileField, hint, input, link, node, section } from './dom.js';
import { repositoryScan } from './repository-scan.js';
import { installedVersionInputs, installedVersions, renderVersionSets, versionUnavailable } from './versions.js';
import { catalogSets, pinnedInputs, policyCatalogSet } from './catalog-sets.js';
import { contractMatrix, inputIdentities, planInputs } from './input-identities.js';
import { organizationIdentity } from './policy-identity.js';
import { compareDecisions } from './policy-decisions.js';
import { recordCheck } from './record-check.js';
import { managedWorkspace } from './managed-policy.js';
import { teamEntry } from './team-entry.js';
import { readVersionInputs } from './version-inputs.js';
import { renderCatalog, verifyCatalogDocument } from './catalog.js';
import { savedCatalogChoices } from './catalog-choices.js';
import { personalFilePermission, showEnterprisePolicy, reviewTeamSelection } from './organization.js';
import { renderPolicyAuthoring, sourceMenu } from './policy-authoring.js';
import { renderToolSetup } from './tool-setup.js';
import { checkedOwnSources, ownSources, ownSourceSummary } from './own-sources.js';
import { guidedSetup } from './guided-setup.js';
import { workspaceSetup } from './workspace-setup.js';
import { setupMessage, setupRequest } from './setup-host.js';
import { recipeDocuments } from './tool-documents.js';
import { checkedOrdinaryValues, setupInputsPanel } from './setup-inputs.js';
import { planPreview } from './plan-preview.js';
import { surfaceHandoff } from './surface-handoff.js';
import { renderScan } from './scan.js';
import { personalPreparation } from './personal.js';
import { authoredChanges } from './installed-changes.js';
import { removalReview } from './removal-review.js';
import { maintenancePanel } from './installed-maintenance.js';
import { projectInstructions } from './instructions-editor.js';
import { enterprisePreparation } from './enterprise.js';
import { projectBatch } from './project-batch.js';
import { baseRoutes } from './recipe-setup.js';

const personalSteps = [
  ['clients', 'CLI targets', 'Choose the clients and a base for each.'],
  ['content', 'Catalog and your files', 'Add Catalog items or record your own configuration sources.'],
  ['tools', 'Guides and Tool Setup', 'Choose the tools and instructions for this repository.'],
  ['self-scan', 'Self-scan', 'Review evidence for the content you are considering.'],
  ['preview', 'Preview and verify', 'Check the choices for each CLI before saving.'],
  ['files', 'Saved setup files', 'Export or reopen a setup you can use again.'],
];

const adminSteps = [
  ['org', 'Your organization', 'Name the organization and choose the clients this policy covers.'],
  ['versions', 'Choose version pins', 'Review the product and data versions this policy can refer to.'],
  ['catalog', 'Select from Catalog', 'Choose the Catalog items to include in policy review.'],
  ['byo', 'Bring your own content', 'Record organization-owned sources separately from Catalog.'],
  ['scan', 'Scan your repository', 'Review available Scan evidence before continuing.'],
  ['review', 'Review policy changes', 'Review the draft and check whether the host can prepare it.'],
  ['publish', 'Publish for your team', 'Confirm the organization destination and available publication capability.'],
];

export function stepsFor(role) {
  const steps = role === 'admin' ? adminSteps : [
    role === 'enterprise'
      ? ['start', 'Organization policy', 'Read the policy that governs this setup.']
      : ['start', 'Starting point', 'Start fresh, open a setup file, or choose a reusable Profile.'],
    ...personalSteps,
  ];
  return steps.map(([id, title, description]) => ({ id, title, description }));
}

const draftFormat = 'aih-workbench-setup/1';
export const emptyDraft = () => ({
  format: draftFormat, personalFilePermission: undefined, clients: [], items: [], catalogChoices: {}, organization: '', source: '', instructions: '', instructionUpdates: 'review', firstTask: '', files: [], tools: [], bases: {}, toolExclusions: [], toolClientExclusions: [], toolUpstream: [], guides: 'included', toolPlatform: 'windows-x64', versions: {}, versionSet: '', reviewed: '',
  versionInputs: {}, organizationId: '', accountable: '', accountableContact: '', policyRepository: '', policyLabel: '',
  registrySurface: 'cli', scope: 'project', goal: '', assistance: 'direct',
  ownSources: [], baseItems: {}, inputValues: {},
});

function cleanDraft(value, items) {
  if (value?.format !== draftFormat) throw new Error('Open a setup exported by this Workbench.');
  const draft = emptyDraft();
  for (const key of Object.keys(draft)) {
    const field = value[key] ?? draft[key];
    if (key === 'personalFilePermission') {
      if (field !== undefined && typeof field !== 'boolean') throw Error('Invalid personal file permission.');
      draft.personalFilePermission = personalFilePermission(value);
    } else if (key === 'files') {
      draft.files = checkedFiles(field);
    } else if (key === 'ownSources') {
      draft.ownSources = checkedOwnSources(field);
    } else if (key === 'inputValues') {
      draft.inputValues = checkedOrdinaryValues(field, items);
    } else if (key === 'baseItems') {
      if (typeof field !== 'object' || Array.isArray(field) || Object.values(field).some(ids =>
        !Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) throw new Error('Invalid starting framework choices.');
      draft.baseItems = Object.fromEntries(Object.entries(field).map(([id, ids]) => [id, [...new Set(ids)]]));
    } else if (key === 'catalogChoices') {
      draft.catalogChoices = savedCatalogChoices(field, draft.items);
    } else if (key === 'versionInputs') {
      draft.versionInputs = readVersionInputs(field);
    } else if (Array.isArray(draft[key])) {
      if (!Array.isArray(field) || field.some(entry => typeof entry !== 'string')) throw new Error('Invalid setup selection.');
      draft[key] = [...new Set(field)];
    } else if (key === 'versions' || key === 'bases') {
      if (typeof field !== 'object' || Array.isArray(field) || Object.values(field).some(version => typeof version !== 'string')) throw new Error('Invalid selections.');
      draft[key] = { ...field };
    } else {
      if (typeof field !== 'string') throw new Error('Invalid setup details.');
      if (key === 'scope' && !['project', 'user'].includes(field)) throw new Error('Invalid setup scope.');
      if (key === 'assistance' && !['direct', 'guided'].includes(field)) throw new Error('Invalid setup assistance.');
      if (key === 'registrySurface' && !['', 'cli', 'ide'].includes(field)) throw new Error('Invalid tool registry filter.');
      draft[key] = field;
    }
  }
  return draft;
}

function setChoice(api, key, id, checked) {
  const choices = api.draft[key];
  api.change(key, checked ? [...new Set([...choices, id])] : choices.filter(old => old !== id));
}

function clients(api, onChange = () => {}) {
  const panel = node('div', null, 'ix-stack');
  const choices = node('div', null, 'ix-client-options');
  const eligible = new Map(api.data.clients.map(client => [client.id, client]));
  const registry = api.data.tools.length ? api.data.tools : api.data.clients.map(client => ({ ...client, label: client.name, surface: 'cli' }));
  const surface = node('select');
  for (const [id, label] of [['', 'All tools'], ['cli', 'CLIs'], ['ide', 'IDEs']]) surface.append(new Option(label, id));
  surface.value = api.draft.registrySurface;
  const aliases = node('select');
  const byAlias = new Map(registry.filter(tool => eligible.has(tool.id))
    .flatMap(tool => (tool.aliases ?? []).map(alias => [alias, tool])));

  function render() {
    choices.replaceChildren();
    for (const tool of registry.filter(tool => !surface.value || tool.surface === surface.value)) {
      const client = eligible.get(tool.id);
      const choice = checkbox(client?.name ?? tool.label ?? tool.id, api.draft.clients.includes(tool.id),
        checked => {
          setChoice(api, 'clients', tool.id, checked);
          onChange();
        });
      if (!client) {
        const control = choice.querySelector('input');
        control.disabled = true;
        control.setAttribute('aria-label', tool.label ?? tool.id);
        choice.append(node('small', 'Unavailable as a setup target', 'ix-hint'));
      }
      choices.append(choice);
    }
    if (!choices.childElementCount) choices.append(hint(api.data.gaps.clients ?? 'No tools match this filter.'));
    aliases.replaceChildren(new Option('Choose an alias', ''));
    for (const [alias, tool] of byAlias) {
      if (!surface.value || tool.surface === surface.value) aliases.append(new Option(`${alias} · ${tool.label ?? tool.id}`, alias));
    }
    aliasField.hidden = aliases.options.length === 1;
  }
  const aliasField = field('Select a tool alias', aliases);
  surface.addEventListener('change', () => {
    api.change('registrySurface', surface.value);
    render();
  });
  aliases.addEventListener('change', () => {
    const tool = byAlias.get(aliases.value);
    if (!tool) return;
    setChoice(api, 'clients', tool.id, true);
    onChange();
    render();
    api.status(`${tool.label ?? tool.id} selected.`);
  });
  const unavailable = api.draft.clients.filter(id => !eligible.has(id));
  panel.append(field('Tool registry', surface), aliasField, choices);
  if (unavailable.length) panel.append(hint('Saved targets unavailable in this workspace: ' + unavailable.join(', ')));
  render();
  return panel;
}

function targets(api) {
  const setup = section('Choose a starting framework');
  function refresh() {
    setup.replaceChildren(node('h3', 'Choose a starting framework'));
    const chosen = api.data.clients.filter(client => api.draft.clients.includes(client.id));
    if (!chosen.length) setup.append(hint('Select a CLI target to choose its starting framework.'));
    else if (api.data.hostMode === 'read-only') setup.append(baseRoutes(api, () => chosen));
    for (const client of chosen) {
      const select = node('select');
      select.append(new Option('Choose later', ''));
      for (const framework of api.data.frameworks) {
        if (framework.state === 'ready' || api.data.items.some(item => item.framework === framework.id)) {
          select.append(new Option(framework.name, framework.id));
        }
      }
      const saved = api.draft.bases?.[client.id];
      if (saved && !Array.from(select.options).some(option => option.value === saved)) {
        const option = new Option('Saved framework is unavailable', saved);
        option.disabled = true;
        select.append(option);
      }
      select.value = saved ?? '';
      const check = baseReview(api, client, select);
      select.addEventListener('change', () => {
        api.change('bases', { ...api.draft.bases, [client.id]: select.value });
        api.change('baseItems', { ...api.draft.baseItems, [client.id]: [] });
        check.reset();
      });
      setup.append(field(client.name + ' framework', select), check.node);
    }
  }
  const panel = section('Choose CLI targets', clients(api, refresh));
  const scope = node('select');
  scope.append(new Option('Project folder', 'project'), new Option('User · across projects', 'user'));
  scope.value = api.draft.scope;
  scope.addEventListener('change', () => {
    api.change('scope', scope.value);
    refresh();
  });
  panel.append(field('Setup scope', scope));
  refresh();
  return [panel, setup];
}

function baseReview(api, client, select) {
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  let attempt = 0;
  const items = () => api.data.items.filter(item => item.framework === select.value && item.kind !== 'ai-setup' &&
    (!api.data.itemClients || api.data.itemClients[item.id]?.includes(client.id)));
  const check = action('Check framework fit for ' + client.name, async () => {
    const began = ++attempt;
    const candidates = items();
    if (!candidates.length) {
      output.replaceChildren(hint('No permitted members are available for this target.'));
      return;
    }
    check.disabled = true;
    output.replaceChildren(hint('Checking members with the published Catalog tool profile…'));
    try {
      const result = await setupRequest('inspect-fit', { ids: candidates.map(item => item.id), client: client.id, scope: api.draft.scope }, api.signal);
      if (api.signal.aborted || began !== attempt || !output.isConnected) return;
      if (result.status !== 'ok') {
        output.replaceChildren(hint(setupMessage(result)));
        return;
      }
      const complete = candidates.filter(item => result.fits[item.id]?.available);
      const omitted = candidates.filter(item => !result.fits[item.id]?.available);
      const chosen = new Set(api.draft.baseItems[client.id] ?? []);
      const choices = node('fieldset');
      choices.append(node('legend', 'Members for ' + client.name));
      for (const item of complete) choices.append(checkbox(item.title, chosen.has(item.id), checked => {
        if (checked) chosen.add(item.id);
        else chosen.delete(item.id);
        api.change('baseItems', { ...api.draft.baseItems, [client.id]: [...chosen] });
      }));
      const missing = node('details');
      const list = node('ul');
      for (const item of omitted) list.append(node('li', item.title + ' · ' + (result.fits[item.id]?.reason ?? 'Unavailable')));
      missing.append(node('summary', omitted.length + ' unavailable members'), list);
      output.replaceChildren(hint(`${complete.length} of ${candidates.length} members have complete individual placement plans. Whole-framework routes require a published recipe.`),
        ...(complete.length ? [choices] : []), ...(omitted.length ? [missing] : []));
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('Catalog could not check this framework.'));
    } finally {
      if (began === attempt) check.disabled = !select.value;
    }
  });
  function reset() {
    attempt++;
    output.replaceChildren();
    check.disabled = !select.value || api.data.hostMode !== 'read-only';
  }
  const box = node('div', null, 'ix-stack');
  box.append(check, output);
  reset();
  return { node: box, reset };
}

function files(api) {
  const buttons = node('div', null, 'ix-buttons');
  buttons.append(action('Export setup', () => downloadJson('workbench-setup.json', {
    ...api.draft, ...(api.role === 'individual' && !Object.keys(api.draft.versions).length &&
      { versions: installedVersions(api.data), versionInputs: installedVersionInputs(api.data) }), inputValues: checkedOrdinaryValues(api.draft.inputValues, api.fullData.items),
  }), true),
    fileField('Open a saved setup', '.json,application/json', async file => {
      if (file.size > 1024 * 1024) throw new Error('Choose a saved setup smaller than 1 MB.');
      const draft = cleanDraft(JSON.parse(await file.text()), api.fullData.items);
      if (api.role === 'enterprise' && (
        draft.clients.some(id => !api.data.clients.some(client => client.id === id)) ||
        draft.items.some(id => !api.data.items.some(item => item.id === id)) ||
        Object.values(draft.bases).some(id => id && !api.data.frameworks.some(framework => framework.id === id)) ||
        Object.entries(draft.baseItems).some(([client, ids]) => ids.some(id =>
          !api.data.items.some(item => item.id === id) || (api.data.itemClients && !api.data.itemClients[id]?.includes(client)))))) {
        throw new Error('This setup contains choices outside the current organization selection.');
      }
      if (api.role === 'admin') draft.reviewed = '';
      api.replaceDraft(draft);
      api.status('Saved setup opened.');
    }, api.status));
  return buttons;
}

function plan(host, api) {
  const { draft, data, role } = api;
  const selected = draft.items.map(id => data.items.find(item => item.id === id)).filter(Boolean);
  const eligibleClients = data.clients.filter(client => draft.clients.includes(client.id));
  const details = section('Draft selections', facts([
    ['CLI targets', eligibleClients.map(client => client.name).join(', ') || 'None'],
    ['Scope', draft.scope === 'user' ? 'User · across projects' : 'Project folder'],
    ['Starting frameworks', eligibleClients.flatMap(client => {
      const saved = draft.bases[client.id];
      if (!saved) return [];
      return [client.name + ': ' + (data.frameworks.find(framework => framework.id === saved)?.name ?? 'Unavailable')];
    }).join(', ') || null],
    ['Starting framework members', eligibleClients.flatMap(client => {
      const ids = draft.baseItems[client.id] ?? [];
      return ids.length ? [client.name + ': ' + ids.map(id => data.items.find(item => item.id === id)?.title ?? id + ' (unavailable)').join(', ')] : [];
    }).join(' · ') || null],
    ['Catalog items', selected.map(item => item.title).join(', ') || 'None'],
    ['Guides', draft.guides === 'included' ? 'Included in draft' : 'Omitted from draft'],
    ['Tool Setup platform', draft.toolPlatform],
    ['Unavailable selections', selected.length === draft.items.length ? null : String(draft.items.length - selected.length)],
    ['First task', draft.firstTask || null],
    ['Supporting files', draft.files.map(file => file.name).join(', ') || 'None'],
    ['Source and instructions', draft.source || draft.instructions ? 'Recorded in the setup file' : 'None'],
  ]));
  const sourceRecords = checkedOwnSources(draft.ownSources);
  if (sourceRecords.length) details.append(section('Your source declarations',
    hint('These source records are available for review; the Catalog installation below covers selected Catalog files.'), ...ownSourceSummary(sourceRecords)));
  if (selected.length !== draft.items.length) {
    details.append(link('Review earlier Catalog choices', api.route('content')));
  }
  const output = node('div', null, 'ix-stack');
  if (data.hostMode === 'read-only') details.append(setupInputsPanel(api, selected, eligibleClients));
  if (data.verification?.reason && data.verification.declared) details.append(hint(data.verification.reason + ' Plans made here carry no Catalog data pin.'));
  if (draft.scope === 'user') details.append(hint('User scope changes this account’s client folders. Core’s review names the exact folder. This host applies project changes only.'));
  if (role === 'enterprise' && data.hostMode === 'read-only') {
    host.append(details);
    enterprisePreparation(host, api, selected, eligibleClients);
    if (api.published?.source?.commitSha) host.append(projectInstructions(api, eligibleClients));
    host.append(projectBatch(api, selected, eligibleClients));
    return;
  }
  if (role === 'individual' && data.hostMode === 'read-only') {
    host.append(details);
    personalPreparation(host, api, selected.length === draft.items.length ? selected : [], eligibleClients);
    host.append(projectInstructions(api, eligibleClients), projectBatch(api, selected, eligibleClients));
    return;
  }
  output.setAttribute('role', 'status');
  const preview = action('Check Catalog selection', async () => {
    preview.disabled = true;
    output.replaceChildren(hint('Checking the Catalog selections with the authoring host…'));
    try {
      output.replaceChildren();
      for (const client of eligibleClients) {
        const row = section(client.name);
        row.append(hint('Checking…'));
        output.append(row);
        const result = await data.previewPlan(selected, { tool: client.id, enterprise: role !== 'individual' });
        const diagnostics = [...(result.diagnostics ?? []), ...(result.value?.diagnostics ?? [])];
        row.replaceChildren(node('h3', client.name),
          hint(result.bytes ? 'Catalog selection prepared for this target.' : result.reason ?? 'Review the authoring result for this target.'));
        for (const diagnostic of diagnostics) row.append(hint(diagnostic.message ?? diagnostic.code));
        if (result.bytes) row.append(action('Export reviewed selection', () => download('workbench-selection.json', result.bytes)));
      }
    } catch (error) {
      output.append(hint(error.message));
    } finally {
      preview.disabled = false;
    }
  }, true);
  if (data.gaps.plan) details.append(hint(data.gaps.plan));
  preview.disabled = !data.previewPlan || Boolean(data.gaps.plan) || !selected.length || selected.length !== draft.items.length || !eligibleClients.length;
  host.append(details, section(null, preview, output));
}

export function renderJourney(host, step, api) {
  const { draft, data, role, change } = api;
  // Nothing of the team is shown, or can be read, until GitHub verifies access again.
  if (managedWorkspace().status === 'signed-out') {
    host.append(teamEntry(api));
    return;
  }
  if (role === 'admin' && step !== 'versions' && step !== 'org' && versionUnavailable(draft.versions, data, draft.versionInputs)) {
    host.append(section('Version set unavailable', hint('This draft refers to a version set that is not installed.'),
      link('Choose installed versions', api.route('versions'))));
    return;
  }
  const prepared = data.hostMode === 'read-only';
  const pins = role === 'individual' && pinnedInputs(api);
  if (pins && (step === 'start' || step === 'files' || versionUnavailable(draft.versions, data, draft.versionInputs))) host.append(pins);
  if (step === 'start') {
    if (role === 'enterprise') {
      host.append(teamEntry(api));
      if (prepared) host.append(policyCatalogSet(api));
      showEnterprisePolicy(host, api);
      if (prepared) host.append(...(api.published?.source ? [compareDecisions(api, data.items, data.clients)] : []), inputIdentities(api), contractMatrix(api));
      host.append(...guidedSetup(api), link('Choose a Profile', api.route('profiles')));
    }
    else host.append(section('Start a personal setup',
      hint('Select your CLI targets now or choose a reusable starting point.'),
      field('First task', input(draft.firstTask, value => change('firstTask', value))),
      link('Choose a Profile', api.route('profiles')), files(api)), ...guidedSetup(api),
    ...(prepared ? [catalogSets(api), contractMatrix(api)] : []));
  } else if (step === 'org') {
    host.append(teamEntry(api), section('Organization details',
      field('Organization name', input(draft.organization, value => change('organization', value))),
      section('CLI targets', clients(api))), organizationIdentity(api), ...guidedSetup(api));
    host.append(renderPolicyAuthoring(api));
  } else if (step === 'versions') {
    renderVersionSets(host, api);
    if (prepared) host.append(catalogSets(api), planInputs(api, data.items.filter(item => draft.items.includes(item.id)),
      data.clients.filter(client => draft.clients.includes(client.id))), inputIdentities(api), contractMatrix(api));
  } else if (step === 'clients') {
    host.append(...targets(api));
  } else if (step === 'content' || step === 'catalog') {
    const panel = section('Select from Catalog');
    host.append(panel);
    renderCatalog(panel, api);
    if (data.hostMode === 'read-only') {
      panel.append(verifyCatalogDocument(api));
      if (step === 'catalog') {
        panel.append(recipeDocuments(api), planPreview(api, data.items.filter(item => draft.items.includes(item.id)),
          data.clients.filter(client => draft.clients.includes(client.id))).node);
        host.append(sourceMenu(api));
      }
      else panel.append(recordCheck(api));
    }
    if (step === 'content') {
      sourceFiles(host, api);
      host.append(ownSources(api));
      if (role === 'individual' && data.hostMode === 'read-only') host.append(authoredChanges(api));
    }
  } else if (step === 'byo') {
    sourceFiles(host, api);
    host.append(ownSources(api), ...(prepared ? [recordCheck(api)] : []));
    if (data.hostMode === 'read-only') host.append(authoredChanges(api, { review: false }), removalReview(api));
    const importedGrant = draft.policyAuthoring?.base?.entries?.some(entry =>
      entry.id === 'workbench-personal-file' && entry.obligation === 'permitted' && entry.change);
    const permission = personalFilePermission(draft);
    const inherited = hint('Using the imported policy’s personal-file permission.');
    host.append(checkbox('Permit members to add a personal instruction file', permission ?? importedGrant ?? false,
      value => {
        change('personalFilePermission', value);
        inherited.remove();
      }));
    if (importedGrant && permission === undefined) host.append(inherited);
  } else if (step === 'tools') {
    renderToolSetup(host, api);
    if (data.hostMode === 'read-only') host.append(setupInputsPanel(api,
      data.items.filter(item => draft.items.includes(item.id)), data.clients.filter(client => draft.clients.includes(client.id))));
  } else if (step === 'scan' || step === 'self-scan') {
    if (api.data.repositoryScanAvailable) repositoryScan(host, api);
    renderScan(host, api);
  } else if (step === 'review') {
    reviewTeamSelection(host, api);
    if (data.hostMode === 'read-only') host.append(surfaceHandoff(api, files(api)), removalReview(api));
    host.append(workspaceSetup(api));
  } else if (step === 'preview') {
    plan(host, api);
    if (data.hostMode === 'read-only') host.append(surfaceHandoff(api, files(api)));
    if (prepared) host.append(planInputs(api, data.items.filter(item => draft.items.includes(item.id)),
      data.clients.filter(client => draft.clients.includes(client.id))));
    host.append(workspaceSetup(api));
  } else if (step === 'files' || step === 'publish') {
    if (step === 'publish') {
      reviewTeamSelection(host, api, true);
      if (data.hostMode === 'read-only') host.append(planPreview(api, data.items.filter(item => draft.items.includes(item.id)),
        data.clients.filter(client => draft.clients.includes(client.id))).node);
    }
    host.append(section(step === 'publish' ? 'Keep the draft' : 'Saved setup files', files(api)), ...(role === 'individual' && prepared ? [catalogSets(api)] : []), workspaceSetup(api));
    if (step === 'files' && role !== 'admin' && data.hostMode === 'read-only') host.append(maintenancePanel(api), ...(role === 'individual' ? [authoredChanges(api)] : []));
  }
}
