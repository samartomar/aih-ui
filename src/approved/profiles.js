import { action, checkbox, facts, field, fileField, hint, input, link, node, section, readStored, store } from './dom.js';
import { make as icon } from './icons.js';
import { setupMessage, setupRequest } from './setup-host.js';
import { planResult } from './setup-plan.js';
import { format, readProfile, readTeamProfile, resolveProfileChoices } from './profile-model.js';
import { loadPublicProfile, profileLimit, profileText, renderGitHubRecovery, renderProfileSharing, teamProfileRequest } from './profile-sharing.js';

export { readProfile, readTeamProfile } from './profile-model.js';

const libraryKey = 'aih-workbench-profiles-v1';
const sharedKey = 'aih-workbench-shared-profiles-v1';
function library(key = libraryKey) {
  const saved = readStored(key, []);
  if (!Array.isArray(saved)) return [];
  return saved.flatMap(profile => {
    try { return [readProfile(profile)]; } catch { return []; }
  });
}

// Name a Profile choice by its Catalog title, or by its plain Catalog ID when the title is unknown.
export function profileChoiceLabel({ id, value }, data, label = 'title') {
  if (value?.[label]) return value[label];
  const list = label === 'name' ? data?.clients : data?.items;
  const known = list?.find(entry => entry.id === id) ??
    (label === 'title' ? list?.filter(entry => entry.itemId === id).at(0) : undefined);
  if (known?.[label]) return known[label];
  return label === 'title' ? /^[0-9a-f]{64}\/(.+)$/.exec(id)?.[1] ?? id : id;
}

// Only an account the host reports as able to open a pull request can propose a team Profile.
export function canProposeTeamProfile(role, kind, config) {
  return role !== 'individual' && (kind === 'saved' || kind === 'team') &&
    config?.status === 'ready' && config.canPropose === true;
}

function put(profile, key = libraryKey) {
  return store(key, [...library(key).filter(old => old.id !== profile.id), profile]);
}

function editProfileItems(api, draft) {
  const results = node('div', null, 'ix-stack');
  const selected = node('div', null, 'ix-stack');
  const query = input('', render);
  query.type = 'search';
  const byId = new Map(api.data.items.map(item => [item.id, item]));
  function render() {
    selected.replaceChildren(hint(draft.items.length + ' selected Catalog items'));
    for (const id of draft.items) {
      const title = byId.get(id)?.title ?? id + ' · unavailable';
      const button = action('Remove ' + title, () => {
        draft.items = draft.items.filter(value => value !== id);
        render();
        query.focus();
      });
      selected.append(button);
    }
    const text = query.value.trim().toLowerCase();
    const matches = text ? api.data.items.filter(item =>
      [item.title, item.itemId].some(value => value?.toLowerCase().includes(text))) : [];
    results.replaceChildren(hint(text ? `${matches.length} matching items${matches.length > 24 ? ' · showing 24' : ''}` : 'Search Catalog to add items.'));
    for (const item of matches.slice(0, 24)) results.append(checkbox(item.title + ' · ' + item.frameworkName,
      draft.items.includes(item.id), checked => {
        draft.items = checked ? [...new Set([...draft.items, item.id])] : draft.items.filter(id => id !== item.id);
        render();
        query.focus();
      }));
  }
  render();
  return section('Catalog selections', selected, field('Search Profile Catalog choices', query), results);
}

function profileEffects(api, profile, choices) {
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Preview the Profile effects'));
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const actionButton = action('Check Catalog placements', async () => {
    const targets = choices.clients.map(choice => choice.value).filter(Boolean);
    const items = choices.items.map(choice => choice.value).filter(Boolean);
    if (!targets.length || !items.length) {
      output.replaceChildren(hint('Select an available item and target in this Profile to see placements.'));
      return;
    }
    actionButton.disabled = true;
    output.replaceChildren(hint('Checking the published Catalog profiles…'));
    try {
      const plans = await Promise.all(targets.map(async client => ({
        client, result: await setupRequest('preview-selections', { ids: items.map(item => item.id),
          client: client.id, scope: api.draft.scope }, api.signal),
      })));
      if (api.signal.aborted) return;
      output.replaceChildren(...plans.map(({ client, result }) => planResult(client, result)));
    } catch {
      if (!api.signal.aborted) output.replaceChildren(hint('The Catalog placement preview could not be read.'));
    } finally {
      actionButton.disabled = false;
    }
  });
  const companions = profile.files?.length ? hint(api.role === 'enterprise' && api.published?.selection?.allowPersonal
    ? 'Selected companion files enter the separate review for personal project files.'
    : 'Companions travel in the Profile if selected for sharing. They require an applicable project-file review before placement.') : null;
  panel.append(hint('This preview shows Catalog placements. Installation requires its own project review.'),
    ...(companions ? [companions] : []), actionButton, output);
  return panel;
}

export function renderProfiles(host, api) {
  const personalKey = libraryKey + ':' + api.workspace.key;
  const localTeam = api.draft.organization || api.workspace.organization;
  const localShareKey = api.role === 'individual' ? sharedKey
    : sharedKey + ':' + (api.workspace.local && localTeam ? JSON.stringify(['local', localTeam]) : api.workspace.teamKey);
  const legacyKey = api.role === 'individual' ? libraryKey : libraryKey + ':' + api.role;
  const legacy = api.workspace.local && !readStored(personalKey, null) ? readStored(legacyKey, null) : null;
  if (Array.isArray(legacy) && store(personalKey, legacy)) store(legacyKey, null);
  const shelf = node('ul', null, 'ix-profile-grid');
  const inspector = section(null);
  const sources = new Map([['saved', 'Saved in this browser'], ['shared', 'Shared in this browser'],
    ['host', 'Host library'], ['team', 'Team Profiles on GitHub'], ['public', 'Public link']]);
  if (api.role === 'individual') sources.delete('team');
  const filter = node('select');
  filter.append(new Option('All sources', ''));
  for (const [id, label] of sources) filter.append(new Option(label, id));
  let hostLibrary = [];
  let hostStatus = 'Loading the host library…';
  let teamLibrary = [];
  let teamStatus = 'Loading team Profiles…';
  let publicProfile;
  let selected = null;
  const teamReceipt = node('div', null, 'ix-stack');
  const proposeAccess = api.role === 'individual' ? Promise.resolve(null)
    : teamProfileRequest('/config', api.signal).catch(() => null);

  function showShelf() {
    const collections = [
      ['saved', library(personalKey).map(profile => ({ profile }))],
      ['shared', library(localShareKey).map(profile => ({ profile }))],
      ['host', hostLibrary.map(profile => ({ profile }))],
      ['team', teamLibrary],
      ['public', publicProfile ? [publicProfile] : []],
    ];
    const profiles = collections.filter(([kind]) => sources.has(kind) && (!filter.value || filter.value === kind))
      .flatMap(([kind, entries]) => entries.map(entry => ({ kind, ...entry })));
    shelf.replaceChildren();
    for (const { kind, profile, source } of profiles) {
      const key = kind + ':' + profile.id;
      const button = action(profile.name, () => {
        selected = key;
        showShelf();
        preview(profile, kind, source);
      });
      button.className = 'ix-profile-card';
      button.setAttribute('aria-pressed', String(key === selected));
      const cover = node('span', null, 'ix-profile-cover');
      cover.append(icon('book', { size: 21 }), icon('arrow-up-right', { size: 13 }));
      button.prepend(cover);
      if (profile.description) button.append(hint(profile.description));
      button.append(hint(sources.get(kind)));
      const entry = node('li');
      entry.append(button);
      shelf.append(entry);
    }
    if (!profiles.length) {
      const empty = { host: hostStatus, team: teamStatus, public: 'Open a public Profile link to preview it here.' };
      shelf.append(node('li', empty[filter.value] ?? 'No Profiles in this view.', 'ix-hint'));
    }
  }

  function preview(profile, kind = 'saved', source) {
    const enterprise = api.role === 'enterprise';
    const choices = resolveProfileChoices(profile, api.fullData ?? api.data, enterprise ? api.data : undefined);
    const baseChoices = Object.entries(profile.suggestedBases ?? {}).map(([client, framework]) => ({
      client, framework: api.data.frameworks.find(entry => entry.id === framework), id: framework,
    }));
    const availability = (choice, label) => profileChoiceLabel(choice, api.fullData ?? api.data, label) +
      (enterprise ? choice.value ? ' · eligible under current policy' : ' · unavailable under current policy' : choice.value ? '' : ' · unavailable');
    const list = node('ul');
    for (const choice of choices.items) list.append(node('li', availability(choice, 'title')));
    const heading = node('h3', profile.name);
    heading.tabIndex = -1;
    inspector.replaceChildren(heading, ...(profile.description ? [hint(profile.description)] : []), facts([
      ['Source', sources.get(kind)],
      ['Repository', source?.repository],
      ['Author', kind === 'team' ? source?.author || 'Unavailable' : null],
      ['Revision', source?.revision ?? source?.commitSha],
      ['File', source?.path],
      ['CLI targets', choices.clients.map(choice => availability(choice, 'name')).join(', ') || 'None'],
      ['Catalog items', String(profile.items.length)],
      ['Suggested frameworks', baseChoices.map(({ client, framework, id }) => client + ' · ' + (framework?.name ?? id + ' unavailable')).join(', ') || null],
      ['Own sources', profile.byo?.map(source => source.name || source.source).filter(Boolean).join(', ') || null],
      ['Companions', profile.files?.map(file => file.name).join(', ') || null],
    ]), ...(list.childElementCount ? [list] : []),
    ...(profile.firstTask ? [profileText('First task', profile.firstTask)] : []),
    ...(profile.instructions ? [profileText('Supporting instructions', profile.instructions)] : []),
    ...(profile.files ?? []).map(file => profileText(file.name, file.text)));
    const buttons = node('div', null, 'ix-buttons');
    const share = destination => renderProfileSharing(inspector, {
      profile, choices, destination, signal: api.signal,
      back: () => preview(profile, kind, source),
      publish: payload => {
        if (!put(payload, localShareKey)) return api.status('The browser could not share this Profile.');
        selected = 'shared:' + profile.id;
        filter.value = 'shared';
        showShelf();
        preview(readProfile(payload), 'shared');
        api.status('Profile shared in this browser.');
      },
      onTeamProposal: showProposal,
    });
    buttons.append(action(kind === 'saved' ? 'Edit Profile' : 'Copy to edit', () =>
      edit(kind === 'saved' ? profile : { ...profile, id: crypto.randomUUID() })),
    action('Export Profile', () => share('export')), action('Prepare public Profile', () => share('public')));
    if (kind === 'saved') buttons.append(action('Share in this browser', () => share('local')));
    const propose = action('Propose team Profile', () => share('team'));
    propose.hidden = true;
    buttons.append(propose);
    proposeAccess.then(config => { propose.hidden = !canProposeTeamProfile(api.role, kind, config); });
    const include = { content: kind === 'saved', bases: false };
    const use = action('Use this Profile', () => {
      const current = resolveProfileChoices(profile, api.fullData ?? api.data, enterprise ? api.currentData() : undefined);
      if (enterprise && (!api.published || !current.eligible)) {
        return api.status('This Profile contains choices outside the current organization policy.');
      }
      api.change('items', [...new Set([...api.draft.items, ...current.items.map(({ id, value }) => value?.id ?? id)])]);
      api.change('clients', [...new Set([...api.draft.clients, ...profile.clients])]);
      if (include.content) {
        if (profile.firstTask && !api.draft.firstTask) api.change('firstTask', profile.firstTask);
        if (profile.instructions) api.change('instructions', [api.draft.instructions, profile.instructions].filter(Boolean).join('\n\n'));
        if (profile.byo?.length && kind === 'saved') api.change('source', [api.draft.source, ...profile.byo.map(entry => entry.source)].filter(Boolean).join('\n'));
        const names = new Set(api.draft.files.map(file => file.name));
        const additions = (profile.files ?? []).filter(file => !names.has(file.name));
        if (additions.length) api.change('files', [...api.draft.files, ...additions]);
      }
      if (include.bases) {
        const allowed = api.currentData();
        const bases = { ...api.draft.bases };
        for (const { client, framework } of baseChoices) {
          if (framework && !bases[client] && api.draft.clients.includes(client) && allowed.frameworks.some(entry => entry.id === framework.id)) {
            bases[client] = framework.id;
          }
        }
        api.change('bases', bases);
      }
      api.returnFromProfiles('Profile added to your setup.');
    }, true);
    if (api.role !== 'admin') {
      use.disabled = enterprise && (!api.published || !choices.eligible);
      buttons.prepend(use);
      if (use.disabled) inspector.append(hint('Choose a Profile whose Catalog items and CLI targets are available under your current organization policy.'));
      if (profile.files?.some(file => api.draft.files.some(existing => existing.name === file.name))) {
        inspector.append(hint('Your setup keeps its existing copy of files with the same name.'));
      }
      if (profile.firstTask || profile.instructions || profile.files?.length) inspector.append(
        checkbox('Include the Profile’s first task and supporting content', include.content, checked => { include.content = checked; }));
      if (baseChoices.some(({ framework }) => framework)) inspector.append(
        checkbox('Use suggested frameworks for targets without a framework', false, checked => { include.bases = checked; }));
    }
    inspector.append(buttons, profileEffects(api, profile, choices));
    heading.focus();
  }

  function edit(profile, fromSetup = true) {
    const draft = profile ? { ...profile, items: [...profile.items], clients: [...profile.clients], files: [...(profile.files ?? [])] } : {
      format, id: crypto.randomUUID(), name: '', description: '',
      items: fromSetup ? [...api.draft.items] : [], clients: fromSetup ? [...api.draft.clients] : [],
      firstTask: fromSetup ? api.draft.firstTask : '', instructions: fromSetup ? api.draft.instructions : '',
      files: fromSetup ? api.draft.files.map(file => ({ ...file })) : [],
      suggestedBases: fromSetup ? Object.fromEntries(Object.entries(api.draft.bases).filter(([, id]) => /^[a-f0-9]{64}$/.test(id))) : {},
      byo: fromSetup && api.draft.source ? [{ name: '', kind: '', source: api.draft.source, revision: '' }] : [],
    };
    const name = input(draft.name, value => { draft.name = value; });
    const chooser = node('fieldset', null, 'ix-section ix-client-options');
    chooser.append(node('legend', 'CLI targets'));
    for (const client of api.data.clients) chooser.append(checkbox(client.name, draft.clients.includes(client.id), checked => {
      draft.clients = checked ? [...draft.clients, client.id] : draft.clients.filter(id => id !== client.id);
    }));
    const companions = node('div', null, 'ix-stack');
    function companionList() {
      companions.replaceChildren(...draft.files.map(file => section(null, profileText(file.name, file.text),
        action('Remove ' + file.name, () => {
          draft.files = draft.files.filter(entry => entry.name !== file.name);
          companionList();
        }))));
    }
    companionList();
    const baseFields = node('fieldset', null, 'ix-stack');
    baseFields.append(node('legend', 'Suggested starting frameworks'));
    for (const client of api.data.clients) {
      const select = node('select');
      select.append(new Option('No suggestion', ''));
      for (const framework of api.data.frameworks.filter(entry => /^[a-f0-9]{64}$/.test(entry.id))) select.append(new Option(framework.name, framework.id));
      select.value = draft.suggestedBases?.[client.id] ?? '';
      select.addEventListener('change', () => {
        const bases = { ...(draft.suggestedBases ?? {}) };
        if (select.value) bases[client.id] = select.value;
        else delete bases[client.id];
        draft.suggestedBases = bases;
      });
      baseFields.append(field(client.name + ' suggested framework', select));
    }
    inspector.replaceChildren(node('h3', profile ? 'Edit Profile' : 'Create a Profile'),
      field('Profile name', name),
      field('Description', input(draft.description, value => { draft.description = value; }, true)),
      field('First task', input(draft.firstTask, value => { draft.firstTask = value; })),
      field('Supporting instructions', input(draft.instructions, value => { draft.instructions = value; }, true)),
      companions, fileField('Add a companion file', '.md,.txt,.json,.yml,.yaml', async file => {
        if (file.size > 250_000 || draft.files.some(entry => entry.name === file.name)) throw Error('Choose a unique text file smaller than 250 KB.');
        const text = await file.text();
        if (text.includes('\0')) throw Error('Choose a text file.');
        draft.files = [...draft.files, { name: file.name, text, allowUpdates: false }];
        companionList();
      }, api.status), chooser, baseFields, editProfileItems(api, draft),
      action('Save Profile', () => {
        draft.name = draft.name.trim();
        if (!draft.name) { name.focus(); api.status('Enter a Profile name.'); return; }
        if (!put(readProfile(draft), personalKey)) { api.status('The browser could not save this Profile.'); return; }
        selected = 'saved:' + draft.id;
        filter.value = 'saved';
        showShelf();
        preview(draft);
        api.status('Profile saved in this browser.');
      }, true));
    name.focus();
  }

  const controls = node('div', null, 'ix-buttons');
  const preset = node('select');
  for (const [id, name] of [['setup', 'Current setup'], ['blank', 'Blank'], ['analyst', 'Analyst example'], ['developer', 'Developer example']]) {
    preset.append(new Option(name, id));
  }
  const create = action('Create Profile', async () => {
    if (preset.value === 'setup' || preset.value === 'blank') return edit(undefined, preset.value === 'setup');
    create.disabled = true;
    try {
      const example = await setupRequest('profile-example', { example: preset.value }, api.signal);
      if (api.signal.aborted) return;
      if (example.status !== 'ok') return api.status(setupMessage(example));
      edit(readProfile({ ...example.profile, id: crypto.randomUUID() }));
    } catch {
      if (!api.signal.aborted) api.status('The example Profile could not be read.');
    } finally {
      create.disabled = false;
    }
  }, true);
  controls.append(field('Start Profile from', preset), create,
    fileField('Import Profile', '.json,application/json', async file => {
      if (file.size > profileLimit) throw new Error('Choose a Profile smaller than 1 MB.');
      const profile = readProfile(JSON.parse(await file.text()));
      if (library(personalKey).some(entry => entry.id === profile.id)) profile.id = crypto.randomUUID();
      if (!put(profile, personalKey)) throw new Error('The browser could not save this Profile.');
      selected = 'saved:' + profile.id;
      filter.value = 'saved';
      showShelf();
      preview(profile);
    }, api.status));
  const publicImport = node('details');
  const publicAddress = node('input');
  publicAddress.type = 'url';
  const publicStatus = hint('');
  publicStatus.setAttribute('role', 'status');
  const openPublic = action('Open public link', async () => {
    openPublic.disabled = true;
    publicStatus.textContent = 'Opening the public Profile…';
    try {
      publicProfile = await loadPublicProfile(publicAddress.value.trim(), api.signal);
      publicStatus.textContent = '';
      selected = 'public:' + publicProfile.profile.id;
      filter.value = 'public';
      showShelf();
      preview(publicProfile.profile, 'public', publicProfile.source);
    } catch (error) {
      if (!api.signal.aborted) publicStatus.textContent = error.message;
    } finally {
      openPublic.disabled = false;
    }
  });
  publicImport.append(node('summary', 'Open a public Profile by link'),
    field('GitHub file link pinned to a commit', publicAddress), openPublic, publicStatus);
  const refreshTeam = action('Refresh team Profiles', async () => {
    refreshTeam.disabled = true;
    teamStatus = 'Loading team Profiles…';
    showShelf();
    try {
      const result = await teamProfileRequest('/profiles', api.signal);
      teamLibrary = (result.profiles ?? []).flatMap(({ profile, source }) => {
        try { return [{ profile: readTeamProfile(profile), source }]; } catch { return []; }
      });
      teamStatus = result.status === 'ready' ? 'The base branch has no team Profiles.' :
        'The team Profile library is unavailable or incomplete.';
    } catch (error) {
      if (api.signal.aborted) return;
      teamLibrary = [];
      teamStatus = error.message;
    } finally {
      refreshTeam.disabled = false;
    }
    showShelf();
  });
  if (sources.has('team')) controls.append(refreshTeam);

  function showProposal(receipt) {
    const note = hint('Team Profile pull request is ' + receipt.status + '.');
    note.setAttribute('role', 'status');
    const check = action('Check pull request status', async () => {
      check.disabled = true;
      try {
        const result = await teamProfileRequest('/status', api.signal, { receipt });
        showProposal(result.receipt);
        if (result.receipt.status === 'merged' && !refreshTeam.disabled) refreshTeam.click();
      } catch (error) {
        if (!api.signal.aborted) note.textContent = error.message;
      } finally {
        check.disabled = false;
      }
    });
    teamReceipt.replaceChildren(note, link('Open GitHub pull request #' + receipt.number, receipt.url), check);
  }

  filter.addEventListener('change', () => {
    selected = null;
    inspector.replaceChildren();
    showShelf();
  });
  host.append(section(null, controls, publicImport, field('Profile source', filter), teamReceipt,
    ...(sources.has('team') ? [renderGitHubRecovery('profile', api.signal, showProposal)] : []), shelf), inspector);
  showShelf();
  if (sources.has('team')) refreshTeam.click();
  fetch('/api/approved-profiles', { signal: api.signal }).then(async response => {
    if (!response.ok) throw new Error('Profile host unavailable.');
    const result = await response.json();
    const unique = new Map();
    for (const value of result.profiles ?? []) {
      try {
        const profile = readProfile(value);
        if (!unique.has(profile.id)) unique.set(profile.id, profile);
      } catch { /* An invalid entry cannot populate the library. */ }
    }
    hostLibrary = [...unique.values()];
    hostStatus = result.status === 'unconfigured' ? 'No host Profile library is configured.' :
      result.status === 'ready' ? 'The host Profile library is empty.' : 'The host Profile library is unavailable or incomplete.';
    showShelf();
  }).catch(() => {
    if (api.signal.aborted) return;
    hostStatus = 'The host Profile library is unavailable.';
    showShelf();
  });
}
