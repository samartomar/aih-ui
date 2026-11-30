import { createHash } from 'node:crypto';
import { selectedClientTarget } from '../workbench/client-target.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { pinnedInputsUnavailable, readVersionInputs } from '../../src/approved/version-inputs.js';

const schema = 'urn:aihq:core:organization:0.1.0';
const selectionFormat = 'aih-workbench-team-selection/1';
const selectionError = message => Object.assign(Error(message), {enterpriseStatus:422});
const inputsUnavailable = message => Object.assign(Error(message), { policyState: 'inputs-unavailable' });
// A Tool Setup recipe's plan also configures its companion MCP item. Core judges that item
// by the recipe's entries inside the recipe's plan, so an unselected companion is prohibited
// like any other item. Policies published earlier carry a separate companion entry; members
// are not offered it as an item while the same policy permits that recipe.
const companionPrefix = 'tool-setup-companion-';
// Plan with the Catalog source's own platform cell.
const hostPlatform = undefined;
const entryId = (prefix, value) => prefix + '-' + createHash('sha256').update(value).digest('hex').slice(0, 24);
const itemKey = item => JSON.stringify([item.framework, item.id]);

export const personalFileChange = {
  schema: 'urn:aihq:core:change:0.1.0',
  id: 'workbench-personal-file',
  description: 'Place a personal supporting file in this project',
  targets: ['project'],
  inputs: {
    name: {type:'string', required:true, maxLength:80},
    text: {type:'string', required:true, maxLength:32768},
  },
  materials: [], prerequisites: [], checks: [],
  operations: [{
    id:'write', purpose:'Place the reviewed personal file', kind:'file.write', scope:'project',
    target:{root:'project', segments:[{literal:'workbench-personal'}, {input:'name'}]},
    content:{input:'text'}, requires:[], checks:[],
  }],
};

export const organizationFileChange = name => ({
  ...personalFileChange,
  id:'workbench-organization-file',
  description:'Place a reviewed organization supporting file in this project',
  operations:[{...personalFileChange.operations[0], purpose:'Place the reviewed organization file',
    target:{root:'project', segments:[{literal:'workbench-organization'}, {literal:name}]}}],
});

const uniqueStrings = values => Array.isArray(values) && values.length <= 256 &&
  values.every(value => typeof value === 'string') && new Set(values).size === values.length;
const checkedText = (value, limit) => typeof value === 'string' && value.length <= limit && !value.includes('\0');
const policyObligations = new Set(['permitted', 'prohibited']);

function policyEdits(value) {
  if (value === undefined) return { rules: [], mcp: 'inherit' };
  if (typeof value !== 'object' || value === null || !Array.isArray(value.rules) || value.rules.length > 32 ||
    !['inherit', 'grant', 'decline'].includes(value.mcp) ||
    value.rules.some(rule => !rule || !['framework', 'item', 'kind'].includes(rule.kind) ||
      !checkedText(rule.subject, 300) || !policyObligations.has(rule.obligation)) ||
    new Set(value.rules.map(row => row.kind + ':' + row.subject)).size !== value.rules.length) {
    throw selectionError('Choose distinct framework defaults and exact exceptions.');
  }
  return value;
}

function compareEntries(before, after) {
  const original = new Map(before.map(entry => [entry.id, entry]));
  const proposed = new Map(after.map(entry => [entry.id, entry]));
  const rows = [];
  for (const [id, entry] of original) {
    const next = proposed.get(id);
    if (JSON.stringify(entry) !== JSON.stringify(next)) rows.push({ id, change: next ? 'changed' : 'removed', before: entry, after: next });
  }
  for (const [id, entry] of proposed) {
    if (!original.has(id)) rows.push({ id, change: 'added', after: entry });
  }
  return rows;
}

function importedSelection(base, entries, selected, allowPersonal, personalIdentity) {
  const result = new Map(base.entries.map(entry => [entry.id, entry]));
  for (const key of selected) {
    const id = entryId('exclude', key);
    const previous = result.get(id);
    if (previous?.obligation === 'prohibited' && previous.content &&
        Object.keys(previous).length === 3 && Object.keys(previous.content).length === 2 &&
        itemKey({ framework: previous.content.framework, id: previous.content.item }) === key) {
      result.delete(id);
    }
  }
  const personal = result.get('workbench-personal-file');
  if (allowPersonal === false && personal?.obligation === 'permitted' && !personal.repositories &&
      personal.change?.identity === personalIdentity && personal.scopes?.length === 1 &&
      personal.scopes[0] === 'project' && personal.inputs?.name?.allowDeclared === true &&
      personal.inputs?.text?.allowDeclared === true) {
    result.delete(personal.id);
  }
  for (const entry of entries) {
    // A newly selected item changes its own rules. The imported policy continues to govern its peers.
    if (entry.id.startsWith('exclude-')) continue;
    const previous = result.get(entry.id);
    if (previous && (previous.repositories || previous.obligation !== entry.obligation ||
        JSON.stringify(previous.scopes) !== JSON.stringify(entry.scopes) ||
        (entry.content ? !previous.content || Object.keys(previous.content).length !== 2 ||
          previous.content.item !== entry.content.item || previous.content.framework !== entry.content.framework
          : previous.change?.identity !== entry.change?.identity))) {
      throw selectionError('An imported rule already uses a Workbench selection identifier with different restrictions.');
    }
    result.set(entry.id, entry);
  }
  return result;
}

export function validPersonalFile(file) {
  return file && typeof file.name === 'string' && /^[a-z0-9][a-z0-9_-]{0,60}\.(md|txt|json|yaml|yml)$/i.test(file.name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(file.name) && checkedText(file.text, 32768);
}

// `core` can supply the public Core contracts and harness modules; the default loads them from the consumer.
export function createEnterprisePolicy({ consumer, published, summary, catalog, core }) {
  const items = new Map(published.items.map(item => [item.id, item]));
  const packages = Object.fromEntries((summary?.packages ?? []).filter(pkg => ['core','catalog','scan'].includes(pkg.name))
    .map(pkg => [pkg.name, pkg]));
  const versions = Object.fromEntries(Object.entries(packages).map(([name, pkg]) => [name, pkg.version]));
  let loaded;
  const modules = core ?? (() => Promise.all([
    loadPublic(consumer, '@aihq/core', './contracts', versions.core),
    loadPublic(consumer, '@aihq/core', './harness', versions.core),
  ]).then(([{api:contracts}, {api:harness}]) => ({contracts, harness})));
  const load = () => loaded ??= modules().then(async ({contracts, harness}) => {
    const change = await contracts.deriveChangeIdentity({ change: personalFileChange });
    if (change.status !== 'ok') throw Error('Core could not validate the personal-file change.');
    return { contracts, harness, personalIdentity:change.changeIdentity };
  });

  function validate(contracts, document) {
    if (document?.schema !== schema) throw Error('This branch must contain a Core organization 0.1.0 document.');
    const result = contracts.validateOrganizationPolicy(document);
    if (result.status !== 'ok') throw Error('Core refused the organization document. ' + (result.problems?.[0]?.message ?? result.status));
    return result.value;
  }

  async function buildPolicy(selection) {
    const { contracts, harness, personalIdentity } = await load();
    if (selection?.format !== selectionFormat || !checkedText(selection.organization, 100) || !selection.organization.trim() ||
      (selection.owner !== undefined && !checkedText(selection.owner, 160)) || !checkedText(selection.source, 500) ||
      !uniqueStrings(selection.clients) || !selection.clients.length || !uniqueStrings(selection.items) ||
      !Array.isArray(selection.files) ||
      !selection.versions || Object.keys(versions).length !== 3 ||
      Object.keys(selection.versions).length !== 3 || Object.entries(versions).some(([name, version]) => selection.versions[name] !== version) ||
      (selection.allowPersonal !== undefined && typeof selection.allowPersonal !== 'boolean')) {
      throw selectionError('Choose an organization, CLI targets and the currently installed product version pins.');
    }
    if (selection.files.length > 16 || selection.files.some(file => !validPersonalFile(file) || typeof file.allowUpdates !== 'boolean') ||
      new Set(selection.files.map(file => file.name.toLowerCase())).size !== selection.files.length) {
      throw selectionError('Choose up to sixteen uniquely named supporting text files. Each file can contain up to 32,768 characters.');
    }
    if (selection.source.trim()) throw selectionError('Add the organization source as supporting text files. A source reference alone cannot be published as native content.');
    const edits = policyEdits(selection.policyAuthoring);
    if (!selection.items.length && !selection.files.length && !selection.allowPersonal && !edits.base && !edits.rules.length) {
      throw selectionError('Choose Catalog items, add organization supporting files, or allow personal files.');
    }
    const source = await catalog();
    if (!source) throw selectionError('The prepared Catalog data is unavailable.');
    const inventory = source.catalog;
    let base;
    if (edits.base) {
      try { base = validate(contracts, edits.base); }
      catch (error) { throw selectionError(error.message); }
      if (!base.sources?.published?.some(pin => pin.repository === inventory.data.repository && pin.commit === inventory.data.commit)) {
        throw selectionError('The imported policy must name the exact prepared Catalog revision.');
      }
    }
    let versionInputs;
    try { versionInputs = readVersionInputs(selection.versionInputs ?? {}); }
    catch (error) { throw selectionError(error.message); }
    const mismatches = pinnedInputsUnavailable(versionInputs, { packages, catalogPin: inventory.data });
    if (mismatches.length) throw selectionError('Unavailable inputs: ' + mismatches.join(', ') + '. Choose the exact saved host inputs.');
    const clientIds = [...new Set(inventory.clients.map(({id}) => selectedClientTarget(harness, id)).filter(tool => tool?.surface === 'cli').map(tool => tool.id))];
    const cli = selection.clients.map(id => selectedClientTarget(harness, id));
    if (cli.some(tool => tool?.surface !== 'cli' || !clientIds.includes(tool.id)) || new Set(cli.map(tool => tool.id)).size !== cli.length) {
      throw selectionError('Choose CLI targets supported by the pinned Catalog and Core registry.');
    }
    const selectedClients = cli.map(tool => tool.id);
    const chosen = selection.items.map(id => items.get(id));
    const exact = new Map(inventory.items.map(item => {
      const framework = inventory.frameworks.find(entry => entry.id === item.framework);
      return [framework?.sha256 + '/' + item.id, item];
    }));
    if (chosen.some(item => !item || !exact.has(item.id))) throw selectionError('A selected item is unavailable from the exact pinned Catalog.');
    const selectedIds = new Set(chosen.map(item => itemKey(exact.get(item.id))));
    const companions = chosen.map(item => exact.get(item.id)).filter(recipe => recipe.kind === 'ai-setup' && recipe.setup?.mcpItem)
      .flatMap(recipe => {
        const mcp = inventory.items.find(item => item.framework === recipe.framework && item.id === recipe.setup.mcpItem);
        return mcp && !selectedIds.has(itemKey(mcp)) ? [{item:mcp.id, framework:mcp.framework, title:mcp.title ?? mcp.id,
          recipe:recipe.id, recipeTitle:recipe.title ?? recipe.id}] : [];
      });
    const excludedClients = harness.listTools().tools.map(tool => tool.id).filter(id => !selectedClients.includes(id));
    const allowedFrameworks = new Set(chosen.map(item => exact.get(item.id).framework));
    const importedFrameworks = base?.sources?.frameworks;
    if (importedFrameworks && [...allowedFrameworks].some(framework => !importedFrameworks.includes(framework))) {
      throw selectionError('A selection is outside the imported policy’s framework allowlist. Change the source policy explicitly before selecting it.');
    }
    const entries = inventory.items.filter(item => allowedFrameworks.has(item.framework)).flatMap(item => {
      const content = { item: item.id, framework: item.framework };
      const key = itemKey(item);
      if (!selectedIds.has(key)) return [{id:entryId('exclude', key), obligation:'prohibited', content}];
      return [{id:entryId('selected', key), obligation:'permitted', scopes:['project'], clients:selectedClients, content},
        ...(excludedClients.length ? [{id:entryId('other-clis', key), obligation:'prohibited', scopes:['project'], clients:excludedClients, content}] : []),
        {id:entryId('other-scope', key), obligation:'prohibited', scopes:['user'], content}];
    });
    if (selection.allowPersonal) entries.push({
      id:'workbench-personal-file', obligation:'permitted', change:{ identity:personalIdentity }, scopes:['project'],
      clients:selectedClients, inputs:{ name:{allowDeclared:true}, text:{allowDeclared:true} },
    });
    for (const file of selection.files) {
      const change = await contracts.deriveChangeIdentity({change:organizationFileChange(file.name)});
      if (change.status !== 'ok') throw Error('Core could not validate the organization-file change.');
      entries.push({
        id:entryId('organization-file', file.name.toLowerCase()), obligation:'permitted', change:{identity:change.changeIdentity},
        scopes:['project'], clients:selectedClients, inputs:{name:{fixed:file.name}, text:{fixed:file.text}},
        lifecycle:{replace:file.allowUpdates},
      });
    }
    const id = selection.organization.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0,64).replace(/^-|-$/g, '');
    if (!id) throw selectionError('Enter an organization name that includes an ASCII letter or digit.');
    const sources = { frameworks:[...allowedFrameworks], published:[{repository:inventory.data.repository,commit:inventory.data.commit}], own:{kinds:[]} };
    const frameworkByDigest = new Map(inventory.frameworks.map(row => [row.sha256, row.id]));
    const ruleEntries = edits.rules.map(rule => {
      const item = exact.get(rule.subject);
      const framework = frameworkByDigest.get(rule.subject);
      const selector = rule.kind === 'item' && item ? { item: item.id, framework: item.framework }
        : rule.kind === 'framework' && framework ? { framework }
        : rule.kind === 'kind' && inventory.items.some(row => row.kind === rule.subject) ? { kind: rule.subject } : null;
      if (!selector) throw selectionError('A policy selector is unavailable in the pinned Catalog.');
      if (selector.framework && rule.obligation === 'permitted' && importedFrameworks &&
          !importedFrameworks.includes(selector.framework)) {
        throw selectionError('A permitted rule is outside the imported policy’s framework allowlist. Change the source policy explicitly before granting it.');
      }
      if (selector.framework && !base) allowedFrameworks.add(selector.framework);
      return { id: entryId('review-rule', rule.kind + ':' + rule.subject), obligation: rule.obligation,
        scopes: ['project'], clients: selectedClients, content: selector };
    });
    const ruleMatchesItem = (rule, entry) => entry.content?.framework === rule.content.framework &&
      (rule.content.item === undefined || entry.content?.item === rule.content.item);
    const overridden = entries.filter(entry =>
      !ruleEntries.some(rule => rule.content.framework && ruleMatchesItem(rule, entry)));
    const proposed = base ? importedSelection(base, entries, selectedIds, selection.allowPersonal, personalIdentity)
      : new Map(overridden.map(entry => [entry.id, entry]));
    for (const entry of ruleEntries) proposed.set(entry.id, entry);
    if (edits.mcp === 'decline') {
      const targets = [{ kind: 'mcp' }, ...inventory.items.filter(item => item.kind === 'ai-setup' && item.setup?.mcpItem &&
        (allowedFrameworks.has(item.framework) || base)).map(item => ({ item: item.id, framework: item.framework }))];
      for (const content of targets) {
        const id = entryId('mcp-decline', JSON.stringify(content));
        // A generated identical direct permit would contradict the explicit decline.
        for (const [key, entry] of proposed) {
          if (!base && entry.obligation === 'permitted' && entry.content?.item && ruleMatchesItem({ content }, entry)) proposed.delete(key);
        }
        proposed.set(id, { id, obligation: 'prohibited', scopes: ['project'], content });
      }
    } else if (edits.mcp === 'grant') {
      const frameworks = [...new Set([...(base?.sources?.frameworks ?? []), ...allowedFrameworks])];
      if (!frameworks.length) throw selectionError('Choose a framework for the MCP grant.');
      const mcpItems = new Set(inventory.items.filter(item => item.kind === 'mcp' && frameworks.includes(item.framework)).map(itemKey));
      for (const [id, entry] of proposed) {
        if (!base && id.startsWith('exclude-') && mcpItems.has(JSON.stringify([entry.content?.framework, entry.content?.item]))) proposed.delete(id);
      }
      for (const framework of frameworks) {
        const id = entryId('mcp-grant', framework);
        proposed.set(id, { id, obligation: 'permitted', scopes: ['project'], clients: selectedClients, content: { kind: 'mcp', framework } });
      }
    }
    const finalSources = base?.sources ?? { ...sources, frameworks: [...allowedFrameworks] };
    const content = { ...(base ?? {schema, id}), entries:[...proposed.values()], sources: finalSources };
    try { validate(contracts, content); }
    catch (error) { throw selectionError(error.message); }
    return {content, companions, selection: {format:selectionFormat, organization:selection.organization.trim(),
      source:selection.source.trim(), clients:selection.clients, items:selection.items, versions, files:selection.files,
      ...(selection.policyAuthoring && { policyAuthoring: edits }), ...(Object.keys(versionInputs).length && { versionInputs }),
      ...(selection.allowPersonal !== undefined && { allowPersonal: selection.allowPersonal })},
      changes: compareEntries(base?.entries ?? entries, content.entries)};
  }

  async function reviewPolicy(selection) {
    const draft = await buildPolicy(selection);
    const { contracts, harness } = await load();
    const source = await catalog();
    const itemsToPlan = draft.selection.items.map(id => items.get(id));
    const admission = await Promise.all(draft.selection.clients.map(async client => {
      if (!itemsToPlan.length) return { client, status: 'unavailable', reason: 'The draft selects supporting files only.' };
      const { requestParts, response } = source.prepareSelection(itemsToPlan, client);
      if (!requestParts) return { client, status: 'unavailable', reason: response?.plan?.reason ?? 'Catalog could not produce a complete plan.',
        problems: response?.plan?.problems ?? [] };
      const target = { project: null, client: selectedClientTarget(harness, client) };
      return { client, ...await contracts.previewAdmission({ organization: draft.content,
        request: { ...requestParts, schema: 'urn:aihq:core:plan-request:0.1.0', mode: 'enterprise', scope: 'project', target } }) };
    }));
    const exceptions = draft.selection.policyAuthoring?.rules.filter(rule => rule.kind === 'item') ?? [];
    const itemAdmission = await Promise.all(exceptions.map(async rule => {
      const item = items.get(rule.subject);
      const client = draft.selection.clients[0];
      const { requestParts } = source.prepareSelection([item], client);
      const target = { project: null, client: selectedClientTarget(harness, client) };
      const check = requestParts && await contracts.previewAdmission({ organization: draft.content,
        request: { ...requestParts, schema: 'urn:aihq:core:plan-request:0.1.0', mode: 'enterprise', scope: 'project', target } });
      return { item: rule.subject, client, rule: entryId('review-rule', rule.kind + ':' + rule.subject),
        ...(check ?? { status: 'unavailable' }) };
    }));
    return { status: 'preview', ...draft, admission, itemAdmission };
  }

  async function openPolicy(content) {
    const { contracts, harness, personalIdentity } = await load().catch(() => {
      throw inputsUnavailable('The installed Core policy interfaces are unavailable.');
    });
    const document = validate(contracts, content);
    const source = await catalog();
    if (!source) throw inputsUnavailable('The prepared Catalog data is unavailable.');
    const data = source?.catalog.data;
    const catalogPin = document.sources?.published?.find(pin =>
      pin.repository === data?.repository && pin.commit === data?.commit);
    if (!catalogPin) throw inputsUnavailable('The prepared Catalog revision differs from the managed policy pin.');

    const permits = document.entries.filter(entry => ['permitted','required','recommended'].includes(entry.obligation) &&
      (!entry.scopes || entry.scopes.includes('project')) && !entry.repositories);
    const tools = source.catalog.clients.map(({id}) => ({id, target:selectedClientTarget(harness, id)}))
      .filter(({target}) => target?.surface === 'cli');
    const canUse = (entry, target) => !entry.clients || entry.clients.includes(target.id);
    const accepted = async request => {
      const result = await contracts.previewAdmission({organization:document, request});
      if (result.status !== 'ok') {
        const path = result.problems?.[0]?.path;
        throw inputsUnavailable('Core could not preview the prepared policy inputs.' + (path ? ' Rejected field: ' + path : ''));
      }
      return result.value.admitted;
    };
    const requestFor = (name, target) => ({
      schema:'urn:aihq:core:' + name + '-request:0.1.0',mode:'enterprise',scope:'project',target:{project:null,client:target},
    });
    const acceptsFile = (change, inputs, target) => accepted({
      ...requestFor('change', target),changes:[{managementId:change.id,change,inputs,requires:[]}],
    });
    // Hide an earlier policy's companion entry only while this document also permits a recipe that configures it.
    const contentKey = (framework, item) => JSON.stringify([framework, item]);
    const configured = new Set(permits.filter(entry => !entry.id.startsWith(companionPrefix) && entry.content?.item).flatMap(entry => {
      const recipe = source.catalog.items.find(item => item.id === entry.content.item && item.framework === entry.content.framework);
      return recipe?.kind === 'ai-setup' && recipe.setup?.mcpItem ? [contentKey(recipe.framework, recipe.setup.mcpItem)] : [];
    }));
    const companionEntry = entry => entry.id.startsWith(companionPrefix) &&
      configured.has(contentKey(entry.content?.framework, entry.content?.item));
    const matchesItem = (entry, item, framework) => entry.content && (!entry.content.item || entry.content.item === item.itemId) &&
      (!entry.content.framework || entry.content.framework === framework.id) &&
      !entry.content.recipe && (!entry.content.kind || entry.content.kind === item.kind);
    // Every item this one needs, directly or through another, or null when one of them is unavailable.
    const neededItems = id => {
      const found = new Map(), pending = [id];
      while (pending.length) {
        const current = source.catalog.items.find(entry => entry.id === pending[0]);
        pending.shift();
        for (const need of current?.dependencies ?? []) {
          if (need === id || found.has(need)) continue;
          const item = published.items.find(entry => entry.itemId === need && source.catalog.frameworks.some(row => row.sha256 === entry.framework));
          const framework = item && source.catalog.frameworks.find(row => row.sha256 === item.framework);
          if (!item || found.size >= 64) return null;
          found.set(need, { item, permits: permits.filter(entry => !companionEntry(entry) && matchesItem(entry, item, framework)) });
          pending.push(need);
        }
      }
      return [...found.values()];
    };
    const itemClients = new Map(), excludedItems = [];
    for (const item of published.items) {
      const framework = source.catalog.frameworks.find(framework => framework.sha256 === item.framework);
      if (!framework) continue;
      const matches = entry => matchesItem(entry, item, framework);
      const matching = permits.filter(entry => !companionEntry(entry) && matches(entry));
      if (!matching.length) {
        if (document.entries.some(entry => entry.obligation === 'prohibited' && matches(entry) &&
            (!entry.scopes || entry.scopes.includes('project')) && !entry.repositories)) excludedItems.push(item.id);
        continue;
      }
      // A Tool Setup recipe is planned for this host's platform first, then for each other
      // platform Catalog qualifies it on, so members receive it whatever their host's platform.
      // A recipe without a qualified platform is not offered. Core admits each plan.
      const setup = item.kind === 'ai-setup' ? source.catalog.items.find(entry => entry.id === item.itemId &&
        entry.framework === framework.id)?.setup : null;
      // An item is usable only with every item it needs. The policy must permit each of them for the same client,
      // and Core judges the whole selection.
      const needed = neededItems(item.itemId);
      if (!needed) continue;
      const selection = [item, ...needed.map(entry => entry.item)];
      const cells = item.kind !== 'ai-setup' ? [undefined] : [...new Set((setup?.qualifications ?? [])
        .filter(record => record.status === 'qualified' && typeof record.platform === 'string').map(record => record.platform))];
      if (cells.length && item.kind === 'ai-setup') cells.unshift(hostPlatform);
      const clients = [];
      for (const {id, target} of tools) {
        if (![matching, ...needed.map(entry => entry.permits)].every(list => list.some(entry => canUse(entry, target)))) continue;
        for (const cell of cells) {
          let requestParts;
          if (cell === hostPlatform) ({requestParts} = source.prepareSelection(selection, id));
          else {
            // A qualified cell this Catalog source cannot plan is skipped.
            try { ({requestParts} = source.prepareSelection(selection, id, cell)); } catch { continue; }
          }
          if (requestParts && await accepted({...requestParts,...requestFor('plan', target)})) {
            clients.push(target.id);
            break;
          }
        }
      }
      if (clients.length) itemClients.set(item.id, clients);
    }

    const personal = permits.filter(entry => entry.change?.identity === personalIdentity &&
      entry.inputs?.name?.allowDeclared === true && entry.inputs?.text?.allowDeclared === true);
    const personalClients = [];
    for (const {target} of tools) {
      if (personal.some(entry => canUse(entry, target)) &&
        await acceptsFile(personalFileChange, {name:'workbench-preview.md',text:'Personal supporting file'}, target)) {
        personalClients.push(target.id);
      }
    }

    const files = [];
    for (const entry of permits) {
      const file = {name:entry.inputs?.name?.fixed, text:entry.inputs?.text?.fixed};
      if (!entry.change || !validPersonalFile(file)) continue;
      const change = organizationFileChange(file.name);
      const identity = await contracts.deriveChangeIdentity({change});
      if (identity.status !== 'ok' || entry.change.identity !== identity.changeIdentity) continue;
      const clients = [];
      for (const {target} of tools) {
        if (canUse(entry, target) && await acceptsFile(change, file, target)) clients.push(target.id);
      }
      if (clients.length) files.push({...file, allowUpdates:entry.lifecycle?.replace === true, clients});
    }
    const clients = [...new Set([...itemClients.values()].flat().concat(personalClients, files.flatMap(file => file.clients)))];
    return { format:selectionFormat, organization:document.id, catalogPin, items:[...itemClients.keys()],
      clients, itemClients:Object.fromEntries(itemClients), excludedItems, personalClients, files, allowPersonal:personalClients.length > 0 };
  }

  return { buildPolicy, openPolicy, reviewPolicy };
}
