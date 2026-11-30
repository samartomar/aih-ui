import { createHash } from 'node:crypto';
import { selectedClientTarget } from '../workbench/client-target.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { pinnedInputsUnavailable, readVersionInputs } from '../../src/approved/version-inputs.js';
import { checkedRules, narrowedRule, ruleProblems } from './policy-rules.mjs';
import { alsoSelected, boundRules, checkedStarting, compareEntries, startFrom } from './policy-starting.mjs';
import { removalPermitted } from './organization-file-rules.mjs';
import { projectRepository } from './project-repository.mjs';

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

function policyEdits(value) {
  if (value === undefined) return { rules: [], mcp: 'inherit' };
  const rules = checkedRules(value?.rules);
  if (typeof value !== 'object' || value === null || !rules || !['inherit', 'grant', 'decline'].includes(value.mcp)) {
    throw selectionError('Choose distinct framework defaults and exact exceptions.');
  }
  const start = checkedStarting(value);
  if (!start) throw selectionError('The draft names entries that its starting policy does not hold. Open the starting policy again.');
  return { rules, mcp: value.mcp, ...(value.base && { base: value.base }), ...start };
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
export function createEnterprisePolicy({ consumer, published, summary, catalog, core, repository = projectRepository() }) {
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
    if (result.status !== 'ok') {
      throw Object.assign(Error('Core refused the organization document. ' + (result.problems?.[0]?.message ?? result.status)),
        { problems: ruleProblems(result.problems, document) });
    }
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
    if (selection.files.length > 16 || selection.files.some(file => !validPersonalFile(file) || typeof file.allowUpdates !== 'boolean' ||
      (file.allowRemoval !== undefined && typeof file.allowRemoval !== 'boolean')) ||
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
        lifecycle:{replace:file.allowUpdates, ...(file.allowRemoval && {remove:true})},
      });
    }
    const shortId = typeof selection.organizationId === 'string' ? selection.organizationId.trim() : '';
    const id = shortId ||
      selection.organization.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0,64).replace(/^-|-$/g, '');
    if (!id) throw selectionError('Enter an organization name that includes an ASCII letter or digit.');
    if (shortId && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(shortId)) {
      throw selectionError('Use a short ID of lower-case letters, digits, dots, dashes or underscores.');
    }
    if (base && shortId && base.id !== shortId) {
      throw selectionError('The imported policy has the short ID ' + base.id + '. Keep it or start from a new policy.');
    }
    const sources = { frameworks:[...allowedFrameworks], published:[{repository:inventory.data.repository,commit:inventory.data.commit}], own:{kinds:[]} };
    const frameworkByDigest = new Map(inventory.frameworks.map(row => [row.sha256, row.id]));
    const registryIds = new Set(harness.listTools().tools.map(tool => tool.id));
    const rules = [...edits.rules].sort((a, b) => Number(narrowedRule(a)) - Number(narrowedRule(b)));
    const selectorOf = rule => {
      const item = exact.get(rule.subject);
      const framework = frameworkByDigest.get(rule.subject);
      return rule.kind === 'item' && item ? { item: item.id, framework: item.framework }
        : rule.kind === 'framework' && framework ? { framework }
        : rule.kind === 'kind' && inventory.items.some(row => row.kind === rule.subject) ? { kind: rule.subject } : null;
    };
    const bound = boundRules({ base, rules: edits.rules, selectorOf, starting: edits.starting, removed: edits.removed });
    const ruleEntries = rules.map(rule => {
      const selector = selectorOf(rule);
      if (!selector) throw selectionError('A policy selector is unavailable in the pinned Catalog.');
      if (selector.framework && rule.obligation === 'permitted' && importedFrameworks &&
          !importedFrameworks.includes(selector.framework)) {
        throw selectionError('A permitted rule is outside the imported policy’s framework allowlist. Change the source policy explicitly before granting it.');
      }
      if (rule.clients?.some(client => !registryIds.has(client))) {
        throw selectionError('A policy rule names a client outside the Core registry.');
      }
      if (selector.framework && !base && !allowedFrameworks.has(selector.framework)) {
        // Core admits a framework's other content by default, so a narrowed rule cannot bring in a new framework.
        if (narrowedRule(rule) && rule.obligation !== 'prohibited') {
          throw selectionError('Select an item from this framework, or permit the framework, before narrowing its rule.');
        }
        allowedFrameworks.add(selector.framework);
      }
      return { id: bound.ids.get(rule), obligation: rule.obligation,
        scopes: rule.scopes ?? ['project'], clients: rule.clients ?? selectedClients,
        ...(rule.repositories && { repositories: rule.repositories }), content: selector };
    });
    const broadEntries = new Set(ruleEntries.filter((entry, index) => !narrowedRule(rules[index])));
    const ruleMatchesItem = (rule, entry) => entry.content?.framework === rule.content.framework &&
      (rule.content.item === undefined || entry.content?.item === rule.content.item);
    const overridden = entries.filter(entry =>
      !ruleEntries.some(rule => broadEntries.has(rule) && rule.content.framework && ruleMatchesItem(rule, entry)));
    const pair = item => ({ item: item.id, framework: item.framework });
    const built = base && startFrom({ base, bound, ruleEntries, rules, selectorOf, generated: entries, selected: selectedIds, entryId,
      starting: edits.starting && { rules: edits.starting.rules,
        items: edits.starting.items.filter(id => exact.has(id)).map(id => itemKey(exact.get(id))) },
      removed: edits.removed, mcpChanged: Boolean(edits.starting) && edits.starting.mcp !== edits.mcp, items: inventory.items.map(pair),
      merge: (policy, generated) => importedSelection(policy, generated, selectedIds, selection.allowPersonal, personalIdentity) });
    const proposed = built?.proposed ?? new Map([...overridden, ...ruleEntries].map(entry => [entry.id, entry]));
    if (base && edits.mcp !== 'inherit') {
      // Granting and declining replace each other's entries.
      for (const [id, entry] of proposed) {
        if (edits.mcp === 'grant' ? id === entryId('mcp-decline', JSON.stringify(entry.content ?? null))
          : id === entryId('mcp-grant', entry.content?.framework ?? '')) proposed.delete(id);
      }
    }
    if (edits.mcp === 'decline') {
      const targets = [{ kind: 'mcp' }, ...inventory.items.filter(item => item.kind === 'ai-setup' && item.setup?.mcpItem &&
        (allowedFrameworks.has(item.framework) || base && edits.starting?.mcp !== 'decline')).map(item => ({ item: item.id, framework: item.framework }))];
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
    const finalSources = built?.sources ?? { ...sources, frameworks: [...allowedFrameworks] };
    const generated = new Set(entries.map(entry => entry.id));
    const content = { ...(base ?? {schema, id}), entries:[...proposed.values()], sources: finalSources };
    try { validate(contracts, content); }
    catch (error) { throw Object.assign(selectionError(error.message), { problems: error.problems }); }
    return {content, companions, selection: {format:selectionFormat, organization:selection.organization.trim(),
      source:selection.source.trim(), clients:selection.clients, items:selection.items, versions, files:selection.files,
      ...(selection.policyAuthoring && { policyAuthoring: edits }), ...(Object.keys(versionInputs).length && { versionInputs }),
      ...(shortId && { organizationId: shortId }),
      ...(selection.allowPersonal !== undefined && { allowPersonal: selection.allowPersonal })},
      entryIds: edits.rules.map(rule => bound.ids.get(rule)),
      retained: alsoSelected((base?.entries ?? []).filter(entry => proposed.has(entry.id) && !generated.has(entry.id)), ruleEntries),
      changes: [...compareEntries(base?.entries ?? entries, content.entries, bound.dropped),
        ...(base && finalSources !== base.sources ? [{ id: 'sources.frameworks', change: 'changed',
          before: { frameworks: base.sources.frameworks }, after: { frameworks: finalSources.frameworks } }] : [])]};
  }

  async function reviewPolicy(selection, compare) {
    let draft;
    try { draft = await buildPolicy(selection); }
    catch (error) {
      if (!error.problems?.length) throw error;
      return { status: 'contradiction', reason: error.message, problems: error.problems };
    }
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
      return { item: rule.subject, client, rule: draft.entryIds[draft.selection.policyAuthoring.rules.indexOf(rule)],
        ...(check ?? { status: 'unavailable' }) };
    }));
    const subjects = [...new Set([...draft.selection.items, ...(compare?.items ?? [])])].slice(0, 32);
    const decisions = compare && await decide({ organization: draft.content, ids: subjects,
      clients: compare.clients ?? draft.selection.clients, repositories: compare.repositories,
      ...(compare.installed && { installed: compare.installed.inventory, project: compare.installed.project }) });
    const requiredInputs = subjects.flatMap(id => (items.get(id)?.inputDefinitions ?? [])
      .map(({ name, required, secret, hasDefault }) => ({ item: id, name, required, secret, hasDefault })));
    return { status: 'preview', ...draft, admission, itemAdmission, requiredInputs, ...(decisions && { decisions }) };
  }

  // Core owns each decision. A repository is declared only when one is compared or configured for this host.
  async function decide({ organization, ids, clients, repositories = [repository ?? null], installed, project = null }) {
    const { contracts, harness } = await load();
    const source = await catalog();
    if (!source) throw inputsUnavailable('The prepared Catalog data is unavailable.');
    const rows = [];
    for (const id of ids) for (const client of clients) {
      const item = items.get(id), target = selectedClientTarget(harness, client);
      let parts;
      try { parts = item && target && source.prepareSelection([item], client); } catch { /* Reported as unavailable below. */ }
      for (const declared of repositories) {
        const row = { item: id, itemId: item?.itemId, client, repository: declared, owner: 'Core' };
        rows.push(row);
        if (!parts?.requestParts) {
          Object.assign(row, { status: 'unavailable', reason: parts?.response?.plan?.reason ?? 'Catalog has no complete plan for this item and CLI.' });
          continue;
        }
        const result = await contracts.previewAdmission({ organization, ...(installed && { installed }),
          request: { ...parts.requestParts, schema: 'urn:aihq:core:plan-request:0.1.0', mode: 'enterprise', scope: 'project',
            target: { project, client: target, ...(declared && { repository: declared }) } } });
        if (result.status !== 'ok') Object.assign(row, { status: 'unavailable', reason: 'Core could not preview this request.', problems: result.problems });
        else Object.assign(row, { status: result.value.admitted ? 'allowed' : 'denied', denials: result.value.denials,
          advisory: result.value.advisory, fulfilment: result.value.fulfilment, installedContext: Boolean(installed) });
      }
    }
    return rows;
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

    const applies = entry => !entry.repositories || entry.repositories.includes(repository);
    const permits = document.entries.filter(entry => ['permitted','required','recommended'].includes(entry.obligation) &&
      (!entry.scopes || entry.scopes.includes('project')) && applies(entry));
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
      schema:'urn:aihq:core:' + name + '-request:0.1.0',mode:'enterprise',scope:'project',target:{project:null,client:target,...(repository && {repository})},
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
    const itemClients = new Map(), excludedItems = [], permittedClients = {};
    for (const item of published.items) {
      const framework = source.catalog.frameworks.find(framework => framework.sha256 === item.framework);
      if (!framework) continue;
      const matches = entry => matchesItem(entry, item, framework);
      const matching = permits.filter(entry => !companionEntry(entry) && matches(entry));
      if (!matching.length) {
        if (document.entries.some(entry => entry.obligation === 'prohibited' && matches(entry) &&
            (!entry.scopes || entry.scopes.includes('project')) && applies(entry))) excludedItems.push(item.id);
        continue;
      }
      // Permission alone, apart from whether the item has a complete plan on its own.
      permittedClients[item.itemId] = tools.filter(({target}) => matching.some(entry => canUse(entry, target))).map(({target}) => target.id);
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
      if (clients.length) files.push({...file, allowUpdates:entry.lifecycle?.replace === true, clients,
        ...(await removalPermitted(contracts, document, file.name, {changeFor:organizationFileChange, personal:personalFileChange}) && {allowRemoval:true})});
    }
    const clients = [...new Set([...itemClients.values()].flat().concat(personalClients, files.flatMap(file => file.clients)))];
    return { format:selectionFormat, organization:document.id, catalogPin, items:[...itemClients.keys()],
      clients, itemClients:Object.fromEntries(itemClients), permittedClients, excludedItems, personalClients, files, allowPersonal:personalClients.length > 0 };
  }

  return { buildPolicy, openPolicy, reviewPolicy, decide };
}
