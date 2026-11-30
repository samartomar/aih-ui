import { iconFor } from '../app/icons.js';
import { browseSelections } from './catalog-choices.js';
import { evidenceDetails } from './scan.js';
import { action, checkbox, facts, field, fileField, hint, input, link, node, section } from './dom.js';
import { fileBytes, setupMessage, setupRequest } from './setup-host.js';
import { offeredToolRecipes } from './tool-setup.js';
import { catalogFacts, itemRecord } from './catalog-facts.js';

const categoryLabels = new Map([
  ['workflow-framework', 'Workflow frameworks'],
  ['guidance', 'Guidance'],
  ['domain-skills', 'Domain skills'],
  ['ai-setup', 'AI setups'],
  ['uncategorized', 'Uncategorized'],
]);

const typeLabel = kind => kind === 'ai-setup' ? 'AI setup' : iconFor('kind', kind).label;

// Where the pointer last was on screen. A browser also dispatches pointerenter when a list scrolls under a pointer that is
// resting, which is not a hover. A document-level pointermove in the bubble phase runs after the pointerenter of the same
// movement, so a row sees the previous position and can tell a real movement from a scroll.
let pointerAt;
if (typeof document !== 'undefined') {
  document.addEventListener('pointermove', event => { pointerAt = [event.screenX, event.screenY]; }, { passive: true });
}
const pointerMoved = event => !pointerAt || event.screenX !== pointerAt[0] || event.screenY !== pointerAt[1];

function disclosure(title, value) {
  const details = node('details');
  details.append(node('summary', title), node('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  return details;
}

function itemDetails(checked, data) {
  const { item, sources, derived, fits } = checked;
  const children = [facts([
    ['Catalog document SHA-256', checked.digest],
    ['Catalog data repository', checked.data?.repository],
    ['Catalog data revision', checked.data?.commit],
    ['Content SHA-256', item.contentSha256],
    ['Behavior SHA-256', item.behaviourSha256],
    ['Source IDs', derived.sourceIds.join(', ')],
    ['Package paths', derived.packagePath.join(', ')],
    ['Total bytes', String(derived.size)],
  ])];
  if (sources.length) children.push(disclosure('Pinned sources and notices', sources));
  if (item.files?.length) children.push(disclosure('Declared files and hashes', item.files));
  children.push(...itemRecord(item, sources));
  for (const fit of fits) {
    const label = data.clients.find(client => client.id === fit.client)?.name ?? fit.client;
    const status = fit.available ? (fit.how === 'edition' ? 'Published edition' : 'Rendered placement')
      : fit.reason ?? 'No complete plan';
    const details = node('details');
    details.append(node('summary', label + ' · ' + status));
    if (fit.profile) details.append(facts([
      ['Profile version', fit.profile.version],
      ['Project placement', fit.profile.placements?.project != null ? JSON.stringify(fit.profile.placements.project) : 'Unavailable'],
      ['User placement', fit.profile.placements?.user != null ? JSON.stringify(fit.profile.placements.user) : 'Unavailable'],
      ['Built-ins of this type', fit.profile.builtIns?.join(', ') || 'None declared'],
      ['Checked client versions', fit.profile.checkedWith?.map(entry => `${entry.app} ${entry.version} · ${entry.date}`).join(', ') || 'Unreported'],
      ['Input mechanisms', fit.profile.inputReferences ? JSON.stringify(fit.profile.inputReferences) : 'Unreported'],
    ]));
    children.push(details);
  }
  return children;
}

export function renderCatalog(host, api) {
  const data = api.data;
  const view = api.viewState ?? {};
  const collections = new Map(data.frameworks.map(framework => [framework.id, framework]));
  const categoryOf = framework => framework?.category ?? 'uncategorized';
  const categoryLabel = category => categoryLabels.get(category) ?? category;
  const itemCategory = item => categoryOf(collections.get(item.framework));
  const toolRecipes = new Set(api.role === 'admin' ? [] : offeredToolRecipes(data, api.draft.clients));
  const itemNames = new Map();
  const itemNameKey = item => JSON.stringify([item.framework, item.kind, item.title]);
  for (const item of data.items) {
    const key = itemNameKey(item);
    itemNames.set(key, (itemNames.get(key) ?? 0) + 1);
  }
  const grid = node('div', null, 'ix-catalog-grid');
  const result = node('div', null, 'ix-catalog-list ix-stack');
  const inspector = section('Quick Look');
  const placeholder = () => inspector.replaceChildren(node('h3', 'Quick Look'),
    hint('Inspect an item to see its published source, compatibility and Scan evidence.'));
  placeholder();
  const filters = node('search', null, 'ix-catalog-filters');
  filters.setAttribute('aria-label', 'Catalog filters');
  const search = node('input');
  search.type = 'search';
  const categories = node('select');
  categories.append(new Option('All categories', ''));
  for (const [category, label] of categoryLabels) categories.append(new Option(label, category));
  const frameworks = node('select');
  frameworks.append(new Option('All frameworks', ''));
  const nameCounts = new Map();
  for (const { name } of data.frameworks) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  for (const framework of data.frameworks) {
    const name = nameCounts.get(framework.name) > 1
      ? `${framework.name} · ${categoryLabel(categoryOf(framework))} · ${framework.sha256.slice(0, 8)}` : framework.name;
    frameworks.append(new Option(name, framework.id));
  }
  const kinds = node('select');
  kinds.append(new Option('All types', ''));
  const types = [...new Set(data.items.map(item => item.kind))].sort((a, b) => typeLabel(a).localeCompare(typeLabel(b)));
  for (const kind of types) kinds.append(new Option(typeLabel(kind), kind));
  const fit = node('select');
  fit.append(new Option('Any tool fit', ''));
  for (const client of data.clients) fit.append(new Option(client.name + ' · complete plan', client.id));
  filters.append(field('Search Catalog', search), field('Category', categories), field('Type', kinds), field('Framework', frameworks));
  const filterControls = [search, categories, kinds, frameworks, fit];
  filterControls.forEach((control, index) => { control.value = view.filters?.[index] ?? ''; });
  const resultStatus = hint('');
  resultStatus.setAttribute('role', 'status');
  const sourceStatus = hint(data.gaps.catalog);
  const fitStatus = hint('');
  fitStatus.setAttribute('role', 'status');
  let fitTimer;
  const fitCache = new Map();
  const fitLoading = new Set();
  const clear = action('Clear filters', () => {
    for (const control of filterControls) control.value = '';
    page = 0;
    delete view.focus;
    delete view.scroll;
    currentItem = undefined;
    request++;
    placeholder();
    render();
    search.focus();
  });
  const filterSummary = node('div', null, 'ix-catalog-filter-summary');
  if (data.hostMode === 'read-only' && data.clients.length) filterSummary.append(field('Tool fit', fit));
  filterSummary.append(resultStatus, fitStatus, clear);
  const compare = node('details', null, 'ix-evidence-fold');
  const compareSummary = node('summary', 'Compare Catalog items (0)');
  const differences = checkbox('Show differences only', false, renderComparison);
  const comparison = node('div', null, 'ix-compare-grid');
  compare.append(compareSummary, differences, comparison);
  const pinned = new Map(data.items.filter(item => view.pins?.includes(item.id)).map(item => [item.id, item]));
  compare.open = Boolean(view.compareOpen);
  differences.querySelector('input').checked = Boolean(view.differences);
  let page = view.page ?? 0;
  let request = 0;
  let currentItem, skipFocus, inspectionTop;
  const selected = new Set(api.draft.items);
  const available = new Set(data.items.map(item => item.id));
  const visibleChoices = new Map();
  const inspectButtons = new Map();
  const pinButtons = new Map();
  let projection = browseSelections(data, selected, api.draft.catalogChoices);
  const previous = node('details', null, 'ix-evidence-fold ix-catalog-prior');
  const pageSize = 8;

  function remember() {
    Object.assign(view, { filters: filterControls.map(control => control.value), page, pins: [...pinned.keys()],
      compareOpen: compare.open, differences: differences.querySelector('input').checked });
  }

  function returnToResults(button, top = window.scrollY) {
    if (!button?.isConnected) {
      search.focus({ preventScroll: true });
    } else {
      skipFocus = button;
      button.focus({ preventScroll: true });
      skipFocus = undefined;
    }
    window.scrollTo({ top, behavior: 'instant' });
  }

  // Record the public identity of an earlier exact choice as soon as the host can still read it.
  const saved = api.draft.catalogChoices;
  if (data.hostMode === 'read-only' && (Object.keys(saved ?? {}).length !== Object.keys(projection.saved).length ||
      Object.entries(projection.saved).some(([id, fingerprint]) => saved?.[id] !== fingerprint))) {
    api.changeCatalogChoices([...selected], projection.saved);
  }

  function saveChoices() {
    const former = projection.replacements;
    projection = browseSelections(data, selected, projection.saved);
    api.changeCatalogChoices([...selected], projection.saved);
    renderPrevious();
    return former.size !== projection.replacements.size ||
      [...former].some(([id, old]) => projection.replacements.get(id) !== old);
  }

  async function inspect(item, trigger, explicit = false) {
    if (skipFocus === trigger) return;
    if (explicit || currentItem !== item.id) inspectionTop = window.scrollY;
    if (currentItem === item.id) return;
    currentItem = item.id;
    const id = ++request;
    const back = action('Return to Catalog results', () => {
      currentItem = undefined;
      request++;
      placeholder();
      returnToResults(inspectButtons.get(item.id) ?? trigger, inspectionTop);
    });
    const loading = hint('Checking this item…');
    loading.setAttribute('role', 'status');
    inspector.replaceChildren(node('h3', item.title), back, loading);
    const clients = data.clients.filter(client => api.draft.clients.includes(client.id) || fit.value === client.id)
      .filter(({ id }) => !data.itemClients || data.itemClients[item.id]?.includes(id)).map(client => client.id);
    const [result, checked] = await Promise.all([
      data.inspectItem(item, { tool: clients[0], enterprise: api.role !== 'individual' })
        .catch(() => ({ compatibility: { reason: 'The source could not be inspected.' } })),
      data.hostMode === 'read-only' ? setupRequest('inspect-item', { id: item.id, clients, scope: api.draft.scope }, api.signal)
        .catch(() => ({ status: 'unavailable', reason: 'The published Catalog record could not be read.' })) : null,
    ]);
    if (id !== request || !inspector.isConnected) return;
    const { compatibility, evidence, source } = result;
    loading.replaceWith(hint(item.description || 'No description published.'), facts([
      ['Framework', item.frameworkName],
      ['Category', categoryLabel(itemCategory(item))],
      ['Type', typeLabel(item.kind)],
      ['Catalog item', item.itemId],
      ['Compatibility', checked?.status === 'ok' && checked.fits.length
        ? checked.fits.map(result => `${result.client} · ${result.available ? result.how : result.reason ?? 'unavailable'}`).join(', ')
        : compatibility?.reason ?? (compatibility?.status ? String(compatibility.status) : 'No result for this item')],
    ]));
    if (checked?.status === 'ok') inspector.append(...itemDetails(checked, data));
    else if (checked) inspector.append(hint(setupMessage(checked)));
    if (evidence) inspector.append(...evidenceDetails(evidence));
    const text = checked?.text ?? (source?.status === 'read' ? source.text : undefined);
    if (typeof text === 'string') {
      inspector.append(disclosure('Published source', text));
    }
  }

  function renderComparison() {
    view.differences = differences.querySelector('input').checked;
    const entries = [...pinned.values()];
    compareSummary.textContent = 'Compare Catalog items (' + entries.length + ')';
    comparison.replaceChildren();
    if (!entries.length) {
      comparison.append(hint('Pin up to three items to compare.'));
      return;
    }
    const rows = [
      ['Framework', item => item.frameworkName],
      ['Category', item => categoryLabel(itemCategory(item))],
      ['Type', item => typeLabel(item.kind)],
      ['Description', item => item.description || 'Not supplied'],
      ['Catalog document SHA-256', item => item.root?.releaseSha256 ?? item.framework ?? 'Not supplied'],
      ['Content SHA-256', item => item.contentSha256 ?? 'Not supplied'],
    ];
    const visible = differences.querySelector('input').checked && entries.length > 1
      ? rows.filter(([, value]) => new Set(entries.map(value)).size > 1)
      : rows;
    for (const item of entries) {
      const remove = action('Remove from comparison', () => togglePin(item, true));
      comparison.append(section(item.title, visible.length ? facts(visible.map(([title, value]) =>
        [title, value(item)])) : hint('The displayed fields match.'), remove));
    }
  }

  function togglePin(item, fromComparison = false) {
    if (pinned.has(item.id)) pinned.delete(item.id);
    else if (pinned.size < 3) pinned.set(item.id, item);
    renderComparison();
    render();
    const focus = fromComparison ? compareSummary : pinButtons.get(item.id);
    focus?.focus({ preventScroll: true });
  }

  compareSummary.addEventListener('click', () => {
    if (!compare.open) view.compareScroll = window.scrollY;
  });
  compare.addEventListener('toggle', () => {
    remember();
    if (!compare.open && view.compareScroll !== undefined) {
      window.scrollTo({ top: view.compareScroll, behavior: 'instant' });
      delete view.compareScroll;
    }
  });

  function renderPrevious() {
    const carried = new Set(projection.replacements.values());
    const missing = [...selected].filter(id => !available.has(id) && !carried.has(id));
    previous.hidden = !data.hostMode || data.hostMode === 'unavailable' || !missing.length;
    if (previous.hidden) return;
    const list = node('ul', null, 'ix-stack');
    for (const id of missing) {
      const row = node('li', null, 'ix-picker-row');
      const remove = action('Remove choice', () => {
        selected.delete(id);
        if (saveChoices()) render();
        if (previous.hidden) search.focus();
        else previous.querySelector('summary').focus();
      });
      remove.setAttribute('aria-label', `Remove choice ${id}`);
      row.append(node('code', id), remove);
      list.append(row);
    }
    previous.replaceChildren(node('summary', 'Previously chosen items need review'),
      hint('These choices remain saved. To replace one, remove the old choice and select an item from the current Catalog.'), list);
  }

  function filterByFit(items) {
    clearTimeout(fitTimer);
    if (!fit.value) {
      fitStatus.textContent = '';
      return items;
    }
    const client = fit.value;
    const eligible = items.filter(item => !data.itemClients || data.itemClients[item.id]?.includes(client));
    const cached = fitCache.get(client) ?? new Map();
    const missing = eligible.filter(item => !cached.has(item.id)).map(item => item.id);
    if (missing.length && !fitLoading.has(client)) {
      fitStatus.textContent = 'Checking for complete Catalog plans…';
      fitTimer = setTimeout(async () => {
        fitLoading.add(client);
        try {
          const result = await setupRequest('inspect-fit', { ids: missing, client, scope: api.draft.scope }, api.signal);
          if (api.signal?.aborted) return;
          for (const id of missing) cached.set(id, result.fits?.[id]?.available === true);
          fitCache.set(client, cached);
          fitLoading.delete(client);
          if (fit.value === client) {
            render();
            if (result.status !== 'ok') fitStatus.textContent = setupMessage(result);
          }
        } catch {
          if (fit.value === client && !api.signal?.aborted) fitStatus.textContent = 'Catalog fit could not be checked.';
        } finally {
          fitLoading.delete(client);
        }
      }, 180);
    } else if (!missing.length) fitStatus.textContent = '';
    return eligible.filter(item => cached.get(item.id) === true);
  }

  function render() {
    const q = search.value.trim().toLowerCase();
    const matching = data.items.filter(item => (!frameworks.value || item.framework === frameworks.value) &&
      (!categories.value || itemCategory(item) === categories.value) &&
      (!kinds.value || item.kind === kinds.value) &&
      (!q || [item.title, item.description, item.itemId, item.frameworkName].some(value => value?.toLowerCase().includes(q))));
    const items = filterByFit(matching);
    const maxPage = Math.max(0, Math.ceil(items.length / pageSize) - 1);
    page = Math.min(page, maxPage);
    remember();
    clear.disabled = !filterControls.some(control => control.value);
    const hasInventory = data.items.length > 0 || !data.gaps.catalog;
    resultStatus.textContent = items.length ? `${items.length} matching ${items.length === 1 ? 'item' : 'items'}`
      : hasInventory && !fitStatus.textContent ? 'No items match these filters.' : '';
    result.replaceChildren();
    visibleChoices.clear();
    inspectButtons.clear();
    pinButtons.clear();
    const framework = items.length ? collections.get(frameworks.value) : undefined;
    if (framework) result.append(node('h4', `${framework.name} · ${categoryLabel(categoryOf(framework))}`, 'ix-catalog-collection'));
    for (const item of items.slice(page * pageSize, (page + 1) * pageSize)) {
      const row = node('div', null, 'ix-picker-row');
      const retained = projection.replacements.get(item.id);
      const label = checkbox(item.title, selected.has(item.id) || !!retained, value => {
        if (value) selected.add(item.id);
        else selected.delete(retained ?? item.id);
        if (saveChoices()) {
          render();
          visibleChoices.get(item.id)?.focus();
        }
      });
      const input = label.querySelector('input');
      visibleChoices.set(item.id, input);
      const copy = node('div', null, 'ix-stack');
      const metadata = framework ? typeLabel(item.kind) : [item.frameworkName, categoryLabel(itemCategory(item)), typeLabel(item.kind)].join(' · ');
      const toolOnly = api.role !== 'admin' && item.kind === 'ai-setup' && !selected.has(item.id) && !retained;
      copy.append(toolOnly ? node('strong', item.title) : label, hint(metadata));
      if (itemNames.get(itemNameKey(item)) > 1) {
        input.setAttribute('aria-label', `${item.title} · ${item.itemId}`);
        copy.append(hint(item.itemId));
      }
      if (retained) {
        const useCurrent = action('Use current version', () => {
          selected.delete(retained);
          selected.add(item.id);
          saveChoices();
          render();
          visibleChoices.get(item.id)?.focus();
        });
        useCurrent.setAttribute('aria-label', `Use current version for ${item.title}`);
        copy.append(hint(`Choice retained. Your draft still pins ${retained.slice(0, 8)}.`), useCurrent);
      }
      const controls = node('div', null, 'ix-buttons');
      const pin = action(pinned.has(item.id) ? 'Unpin' : 'Pin for comparison', () => togglePin(item));
      pinButtons.set(item.id, pin);
      pin.setAttribute('aria-label', (pinned.has(item.id) ? 'Unpin ' : 'Pin for comparison: ') + item.title);
      pin.disabled = !pinned.has(item.id) && pinned.size >= 3;
      const inspectButton = action('Inspect', () => {
        view.focus = item.id;
        view.scroll = window.scrollY;
        void inspect(item, inspectButton, true);
        if (matchMedia('(max-width: 700px)').matches) {
          inspector.querySelector('button')?.focus();
        }
      });
      inspectButton.setAttribute('aria-description', item.title);
      inspectButton.addEventListener('focus', () => {
        if (skipFocus === inspectButton) return;
        view.focus = item.id;
        view.scroll = window.scrollY;
        void inspect(item, inspectButton, true);
      });
      row.addEventListener('pointerenter', event => {
        if (event.pointerType === 'mouse' && pointerMoved(event)) void inspect(item, inspectButton);
      });
      inspectButtons.set(item.id, inspectButton);
      controls.append(inspectButton, pin);
      if (toolRecipes.has(item)) controls.append(link('Tool Setup', api.route('tools')));
      row.append(copy, controls);
      result.append(row);
    }
    if (maxPage > 0) {
      const nav = node('div', null, 'ix-buttons');
      const prev = action('Previous', () => changePage(-1));
      const next = action('Next', () => changePage(1));
      const changePage = offset => {
        page += offset;
        render();
        inspectButtons.values().next().value?.focus();
      };
      prev.disabled = page === 0;
      next.disabled = page === maxPage;
      nav.append(prev, hint((page + 1) + ' / ' + (maxPage + 1)), next);
      result.append(nav);
    }
  }

  for (const control of filterControls) {
    control.addEventListener('input', () => {
      page = 0;
      delete view.focus;
      delete view.scroll;
      currentItem = undefined;
      request++;
      placeholder();
      render();
    });
  }
  const restore = view.focus;
  const position = view.scroll;
  if (api.signal) {
    api.signal.addEventListener('abort', () => clearTimeout(fitTimer), { once: true });
    window.addEventListener('scroll', () => { view.scroll = window.scrollY; }, { passive: true, signal: api.signal });
  }
  grid.append(result, inspector);
  host.append(filters, filterSummary);
  if (sourceStatus.textContent) host.append(sourceStatus);
  host.append(previous, compare, ...(data.hostMode === 'read-only' ? catalogFacts(api, checked => itemDetails(checked, data)) : []), grid);
  renderPrevious();
  renderComparison();
  render();
  if (restore || position) requestAnimationFrame(() => {
    if (api.signal?.aborted) return;
    returnToResults(inspectButtons.get(restore), position);
  });
}

export function verifyCatalogDocument(api) {
  const result = node('div', null, 'ix-stack');
  result.setAttribute('role', 'status');
  async function check(input) {
    result.replaceChildren(hint('Reading the document with Catalog…'));
    try {
      const checked = await setupRequest('verify-content', input, api.signal);
      if (api.signal.aborted) return;
      result.replaceChildren(checked.status === 'ok'
        ? facts([['Catalog reader result', 'Valid'], ['Framework', checked.framework.name], ['Format', checked.schema], ['Items', checked.items]])
        : hint('Catalog reader result · ' + [checked.status, setupMessage(checked)].filter((value, index, all) => all.indexOf(value) === index).join(' · ')));
    } catch {
      if (!api.signal.aborted) result.replaceChildren(hint('The Catalog document could not be checked.'));
    }
  }
  const path = input('', () => {});
  const fold = node('details', null, 'ix-evidence-fold');
  fold.append(node('summary', 'Check a Catalog document'),
    field('Content document in the project folder', path), action('Read content file', () => check({ path: path.value })),
    fileField('Open content document bytes', '.json,application/json', async file => {
      await check({ encoded: await fileBytes(file, 2 * 1024 * 1024) });
    }, api.status), result);
  return fold;
}
