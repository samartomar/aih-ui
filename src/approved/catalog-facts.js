import { action, facts, field, hint, input, node, section } from './dom.js';
import { setupMessage, setupRequest } from './setup-host.js';

const platforms = ['windows-x64', 'windows-arm64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'];
const scopes = { project: 'Project', user: 'User' };
const text = value => typeof value === 'string' ? value : JSON.stringify(value);

function disclosure(title, value) {
  const details = node('details');
  details.append(node('summary', title), node('pre', JSON.stringify(value, null, 2)));
  return details;
}

// Every authored part of an item's record. An absent part is named, so it cannot be mistaken for one left out here.
export function itemRecord(item, sources) {
  const editions = Object.entries(item.editions ?? {});
  const inputs = Object.entries(item.requirements?.inputs ?? {});
  const notices = sources.flatMap(source => (source.notices ?? []).map(notice => ({ source: source.id, ...notice })));
  const children = [facts([
    ['Dependencies', item.dependencies?.join(', ') || 'None declared'],
    ['Inputs', inputs.map(([name, entry]) => name + (entry.isRequired ? ' · required' : ' · optional') + (entry.isSecret ? ' · private' : '')).join(', ') || 'None declared'],
    ['Editions', editions.map(([client, edition]) => client + ' · ' + edition.files.length + ' files').join(', ') || 'None published'],
    ['Source revisions', sources.map(source => source.id + ' · ' + (source.commit ?? source.version ?? source.kind)).join(', ') || 'None declared'],
    ['Notices', notices.map(notice => notice.source + ' · ' + notice.sourcePath).join(', ') || 'None declared'],
    ['Scan key', item.scanKey],
  ])];
  if (editions.length) children.push(disclosure('Published editions', item.editions));
  if (notices.length) children.push(disclosure('Notices', notices));
  if (item.requirements || item.dependencies) children.push(disclosure('Needed items and inputs', {
    requirements: item.requirements, dependencies: item.dependencies,
  }));
  return children;
}

function availabilityRow(row) {
  const outcome = row.available ? 'Complete · ' + (row.how === 'edition' ? 'published edition' : 'rendered for this client')
    : row.reason ?? 'No complete plan';
  return facts([
    [scopes[row.scope], outcome],
    ['Catalog reasons', row.reasons.join(' · ') || null],
    ['Placement', row.places?.join(', ') || null],
    ['With needed items', row.withDependencies && [row.withDependencies.status === 'ok' ? 'Complete' : row.withDependencies.status,
      row.withDependencies.items.join(', '), ...row.withDependencies.reasons].filter(Boolean).join(' · ')],
  ]);
}

function availabilityPanel(api, itemDetails) {
  const all = (api.fullData ?? api.data).items;
  const id = input(api.viewState.exactItem ?? '', value => { api.viewState.exactItem = value; });
  id.spellcheck = false;
  const platform = node('select');
  platform.append(new Option('No platform chosen', ''), ...platforms.map(name => new Option(name, name)));
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  let attempt = 0;
  const check = action('Check exact availability', async () => {
    const began = ++attempt;
    const wanted = id.value.trim();
    const exact = all.filter(item => item.id === wanted);
    const matches = exact.length ? exact : all.filter(item => item.itemId === wanted);
    // Several documents can carry one ID. The pinned data revision is the one this host plans with.
    const item = matches.length > 1 ? matches.find(entry => api.data.items.includes(entry)) ?? matches[0] : matches[0];
    if (!item) {
      output.replaceChildren(hint('No Catalog item has this exact ID.'));
      return;
    }
    output.replaceChildren(hint('Checking each client and scope…'));
    try {
      const clients = api.data.clients.map(client => client.id);
      const [result, record] = await Promise.all([
        setupRequest('inspect-availability', { id: item.id, clients, platform: platform.value || undefined }, api.signal),
        setupRequest('inspect-item', { id: item.id, clients: [], scope: api.draft.scope }, api.signal),
      ]);
      if (began !== attempt || api.signal.aborted) return;
      if (result.status !== 'ok') {
        output.replaceChildren(hint(setupMessage(result)));
        return;
      }
      const grid = node('div', null, 'ix-compare-grid');
      for (const client of api.data.clients) {
        const rows = result.rows.filter(row => row.client === client.id);
        if (rows.length) grid.append(section(client.name, ...rows.map(availabilityRow)));
      }
      const offered = api.data.items.some(entry => entry.id === item.id);
      output.replaceChildren(facts([
        ['Exact ID', result.item], ['Catalog document', item.id.split('/')[0]],
        ['Platform', result.platform ?? 'None chosen'],
        ['Needed items', result.dependencies.join(', ') || 'None declared'],
        ['Published editions', result.editions.join(', ') || 'None'],
        ['Qualified platforms', result.kind === 'ai-setup' ? result.qualifications.map(entry =>
          [entry.platform, entry.status, entry.reason].filter(Boolean).join(' · ')).join('; ') || 'None recorded' : null],
        ['Organization selection', api.role === 'enterprise' && !offered ? 'Not offered by the current organization policy' : null],
      ]), grid, ...(record.status === 'ok' ? [section('Item record', hint(record.item.description || 'No description published.'),
        ...itemDetails(record))] : []));
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('Catalog could not check this item.'));
    }
  });
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Exact item availability'), field('Exact Catalog ID', id), field('Availability platform', platform), check, output);
  return panel;
}

function mechanisms(profile) {
  return [
    ['Links', profile.links?.skill], ['User-only skills', text(profile.userOnly)], ['Arguments', profile.arguments],
    ['Input references', text(profile.inputReferences)], ['MCP fields', profile.mcpFile && text(profile.mcpFile)],
    ['Native plugins', profile.plugins ? ['pin ' + profile.plugins.pin, profile.plugins.scopes?.join(', ')].filter(Boolean).join(' · ') : 'Not described'],
    ['Local plugins', profile.localPlugins ? Object.keys(profile.localPlugins).join(', ') : 'Not described'],
    ['Editions', profile.editionPlaces ? Object.keys(profile.editionPlaces).join(', ') : 'Not described'],
    ['Hook events', profile.hookEvents ? Object.keys(profile.hookEvents).join(', ') : 'Not described'],
  ];
}

function profileRows(profile) {
  const kinds = ['skill', 'agent', 'rule', 'mcp', 'document', 'hook'];
  const provided = Object.entries(profile.provides ?? {});
  return [
    ['Profile version', String(profile.version)],
    ['Checked client versions', profile.checkedWith.map(entry => `${entry.app} ${entry.version} · ${entry.date}`).join(', ') || 'Unreported'],
    ...kinds.flatMap(kind => Object.entries(scopes).map(([scope, label]) => [kind + ' · ' + label.toLowerCase(),
      profile.places?.[kind]?.[scope] != null ? text(profile.places[kind][scope])
        : profile.unsupported?.[kind] ? 'Unsupported: ' + profile.unsupported[kind] : 'No place described'])),
    ...mechanisms(profile),
    ['Unsupported types', Object.entries(profile.unsupported ?? {}).map(([kind, reason]) => kind + ': ' + reason).join(' · ') || 'None declared'],
    ...['skill', 'agent', 'command'].map(kind => ['Built-in ' + kind + 's', provided.find(([name]) => name === kind)?.[1].join(', ') || 'None declared']),
  ];
}

function profilePanel(api) {
  const choices = [0, 1].map(index => {
    const select = node('select');
    for (const client of api.data.clients) select.append(new Option(client.name, client.id));
    select.selectedIndex = Math.min(index, api.data.clients.length - 1);
    return select;
  });
  const output = node('div');
  output.setAttribute('role', 'status');
  let attempt = 0;
  const compare = action('Compare client profiles', async () => {
    const began = ++attempt;
    output.replaceChildren(hint('Reading the published client profiles…'));
    try {
      const result = await setupRequest('compare-profiles', { clients: choices.map(select => select.value) }, api.signal);
      if (began !== attempt || api.signal.aborted) return;
      if (result.status !== 'ok') {
        output.replaceChildren(hint(setupMessage(result)));
        return;
      }
      const grid = node('div', null, 'ix-compare-grid');
      for (const { id, profile } of result.profiles) {
        const name = api.data.clients.find(client => client.id === id)?.name ?? id;
        grid.append(section(name, profile ? facts(profileRows(profile)) : hint('Catalog publishes no tool profile for this client.')));
      }
      output.replaceChildren(grid);
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('The client profiles could not be read.'));
    }
  });
  compare.disabled = !api.data.clients.length;
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Client profiles'), field('First client', choices[0]), field('Second client', choices[1]), compare, output);
  return panel;
}

export function catalogFacts(api, itemDetails) {
  return [availabilityPanel(api, itemDetails), profilePanel(api)];
}
