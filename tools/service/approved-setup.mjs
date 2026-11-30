import { permittedPublicGit, publicGitReason } from './public-git.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as contracts from '@aihq/catalog/contracts';
import * as reader from '@aihq/catalog/reader';
import * as catalogNode from '@aihq/catalog/node';
import * as source from '@aihq/catalog/source';
import { checkRecord } from './record-check.mjs';
import { observeCheckout } from '../consumer/workspace-host.mjs';
import { bindCheckout, exportWorkspace, planBinding, readWorkspace, verifyBindings } from '../consumer/workspace.mjs';
import { inputDefinitions, loadApprovedCatalog } from './approved-source.mjs';
import { clientProfiles, itemAvailability, recipeRoutes } from './catalog-comparison.mjs';

const refused = reason => ({ status: 'unavailable', reason });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = text => Buffer.from(text, 'utf8');
const boundedText = (value, limit) => typeof value === 'string' && bytes(value).length <= limit;
const exactId = /^([a-f0-9]{64})\/(.+)$/;
const scopeOf = value => value === 'user' ? 'user' : 'project';

async function projectFolder(configured, path = '.') {
  if (!isAbsolute(configured ?? '') || !boundedText(path, 1024) || path.includes('\0')) return null;
  try {
    const root = await realpath(configured);
    const folder = await realpath(resolve(root, path));
    const inside = relative(root, folder);
    return inside !== '..' && !inside.startsWith('..' + sep) && !isAbsolute(inside)
      ? { folder, root, label: inside.split(sep).join('/') || '.' } : null;
  } catch {
    return null;
  }
}

function catalogRecord(records, id) {
  const match = typeof id === 'string' && exactId.exec(id);
  if (!match) return null;
  const [, digest, itemId] = match;
  const record = records.get(digest);
  if (!record) return null;
  const checked = reader.getItem(record.content, itemId);
  return checked.status === 'ok' ? { ...record, item: checked.item, digest } : null;
}

function toolProfile(id) {
  if (typeof id !== 'string' || !Object.hasOwn(contracts.toolProfiles ?? {}, id)) return null;
  const checked = reader.readToolProfile(bytes(contracts.toolProfiles[id]));
  return checked.status === 'ok' ? checked.profile : null;
}

function contextualRecords(records, record) {
  // A selected document takes precedence over other revisions of its framework.
  const contents = new Map();
  const repeated = new Set();
  for (const { content, bundled } of records.values()) {
    const id = content.framework.id;
    if (bundled || id === record.content.framework.id) continue;
    if (contents.has(id)) repeated.add(id);
    else contents.set(id, content);
  }
  for (const id of repeated) contents.delete(id);
  if (!record.bundled) contents.set(record.content.framework.id, record.content);
  return [...contents.values()];
}

function itemFit(record, profile, contents, scope, data) {
  if (!profile) return { available: false, how: 'none', reason: 'No published Catalog tool profile for this target.' };
  return reader.availability(record.item, profile, { contents, scope, data });
}

function publishedContext(catalog, ids) {
  const { records, catalogPin, pinnedDocuments } = catalog;
  if (!catalogPin || !ids.every(id => typeof id === 'string' && pinnedDocuments.has(exactId.exec(id)?.[1]))) {
    return { records, data: null };
  }
  // Only verified snapshot documents may contribute dependencies to a pinned plan.
  return { records: new Map([...records].filter(([digest, record]) => record.bundled || pinnedDocuments.has(digest))), data: catalogPin };
}

async function cachedPublisherText(item, sources) {
  const prepared = process.env.AIH_APPROVED_CATALOG_INPUTS ?? process.env.AIH_APPROVED_TOOL_CONSUMER;
  if (!isAbsolute(prepared ?? '')) return undefined;
  let file;
  try {
    file = await open(join(prepared, 'source-cache.json'), 'r');
    const info = await file.stat();
    if (!info.isFile() || info.size > 32 * 1024 * 1024) return undefined;
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) return undefined;
    const cached = JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
    const origin = sources.find(source => source.kind === 'git' && source.repository === cached.source?.repository &&
      source.commit === cached.source?.commit && source.subpath === cached.source?.subpath);
    if (!origin || !Array.isArray(cached.files)) return undefined;
    for (const declared of item.files) {
      if (declared.sourceId !== origin.id || !/\.(?:md|txt|json|ya?ml|toml)$/i.test(declared.sourcePath)) continue;
      const raw = cached.files.find(entry => entry.path === declared.sourcePath && entry.sha256 === declared.sha256)?.bytes?.data;
      const content = decoded(raw, 96 * 1024);
      if (!content || content.length !== declared.bytes || hash(content) !== declared.sha256 || content.includes(0)) continue;
      return new TextDecoder('utf-8', { fatal: true }).decode(content);
    }
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}

function selectionContext(records, ids) {
  const byFramework = new Map();
  const selected = [];
  for (const id of ids) {
    const row = catalogRecord(records, id);
    if (!row) return null;
    const { item, content, digest, bundled } = row;
    const current = byFramework.get(content.framework.id);
    if (current && current.digest !== digest) return null;
    byFramework.set(content.framework.id, row);
    selected.push(item.id);
    if (bundled && content.framework.id !== 'aih') return null;
  }
  const available = new Map();
  const repeated = new Set();
  for (const { content, bundled } of records.values()) {
    const id = content.framework.id;
    if (bundled || byFramework.has(id)) continue;
    if (available.has(id)) repeated.add(id);
    else available.set(id, content);
  }
  for (const id of repeated) available.delete(id);
  for (const [id, row] of byFramework) if (!row.bundled) available.set(id, row.content);
  return { selected, contents: [...available.values()], selectedRecords: [...byFramework.values()] };
}

async function previewSelections({ ids, client, scope }) {
  if (!Array.isArray(ids) || ids.length > 64 || !ids.length || ids.length !== new Set(ids).size) {
    return refused('Choose up to 64 exact Catalog content records.');
  }
  const profile = toolProfile(client);
  if (!profile) return refused('No published Catalog tool profile for this target.');
  const { records, data } = publishedContext(await loadApprovedCatalog(), ids);
  const context = records && selectionContext(records, ids);
  if (!context) return refused('The exact selection is unavailable or uses conflicting revisions of a framework.');
  const result = reader.planInstall(context.selected, context.contents, [profile], { scope: scopeOf(scope), data });
  const selectedDocs = new Set(context.contents);
  const bindings = (result.plan ?? []).flatMap(operation => (operation.inputs ?? []).map(binding => ({
    ...binding, path: operation.path ?? operation.file ?? operation.into, root: operation.root,
  })));
  const active = new Set([...context.selected, ...bindings.map(binding => binding.item)]);
  const inputRequirements = [...records.entries()].flatMap(([digest, { content, bundled }]) => {
    if (!selectedDocs.has(content) && !bundled) return [];
    return content.items.filter(item => active.has(item.id) && item.requirements?.inputs).map(item => ({
      id: `${digest}/${item.id}`, itemId: item.id, title: item.name ?? item.id,
      inputs: inputDefinitions(item).map(entry => ({ ...entry, destinations: bindings.filter(binding =>
        binding.item === item.id && binding.input === entry.name).map(({ path, root, at }) => ({ path, root, at })) })),
    }));
  });
  const chosen = new Set(context.selected);
  const needed = context.contents.flatMap(content => content.items.filter(item => chosen.has(item.id) && item.dependencies?.length)
    .map(item => ({ item: item.id, title: item.name ?? item.id, needs: item.dependencies.map(id => ({ id, selected: chosen.has(id) })) })));
  return { ...result, inputRequirements, dependencies: needed };
}

async function inspectItem({ id, clients, scope }) {
  const { records, data } = publishedContext(await loadApprovedCatalog(), [id]);
  const record = records && catalogRecord(records, id);
  if (!record) return refused('This exact Catalog item is unavailable.');
  const { item, content, digest, bundled } = record;
  const targets = Array.isArray(clients) ? clients.filter(value => typeof value === 'string').slice(0, 16) : [];
  const contents = contextualRecords(records, record);
  const fits = targets.map(client => {
    const profile = toolProfile(client);
    return { client, ...itemFit(record, profile, contents, scopeOf(scope), data), ...(profile ? {
      profile: { version: profile.version, placements: profile.places?.[item.kind], checkedWith: profile.checkedWith,
        builtIns: profile.provides?.[item.kind], inputReferences: profile.inputReferences, plugins: profile.plugins, localPlugins: profile.localPlugins },
    } : {}) };
  });
  const derived = reader.derive(item, content);
  const ids = new Set([...derived.sourceIds, ...Object.values(item.editions ?? {}).flatMap(edition => edition.files ?? []).map(file => file.sourceId)]);
  const sources = content.sources.filter(entry => ids.has(entry.id));
  const material = bundled ? reader.aihContent.files.find(file =>
    item.files.some(entry => entry.sourcePath === file.sourcePath && entry.sourceId === file.sourceId && entry.sha256 === hash(file.bytes))) : undefined;
  const text = material && material.bytes.length <= 96 * 1024 ? Buffer.from(material.bytes).toString('utf8')
    : await cachedPublisherText(item, sources);
  return { status: 'ok', digest, item, derived, sources, fits, data, text };
}

async function inspectAvailability(request) {
  const { records, data } = publishedContext(await loadApprovedCatalog(), [request.id]);
  const record = records && catalogRecord(records, request.id);
  if (!record) return refused('This exact Catalog item is unavailable.');
  return itemAvailability({ record, contents: contextualRecords(records, record), data }, request);
}

async function inspectFit({ ids, client, scope }) {
  if (!Array.isArray(ids) || ids.length > 2000 || ids.some(id => typeof id !== 'string')) {
    return refused('Choose Catalog items for a tool profile check.');
  }
  const profile = toolProfile(client);
  if (!profile) return refused('No published Catalog tool profile for this target.');
  const catalog = await loadApprovedCatalog();
  if (!catalog.records) return refused('The public Catalog content reader is unavailable.');
  const byDocument = new Map();
  const fits = {};
  for (const id of ids) {
    const record = catalogRecord(catalog.records, id);
    if (!record) continue;
    if (!byDocument.has(record.digest)) {
      const { records, data } = publishedContext(catalog, [id]);
      byDocument.set(record.digest, { contents: contextualRecords(records, record), data });
    }
    const { contents, data } = byDocument.get(record.digest);
    fits[id] = itemFit(record, profile, contents, scopeOf(scope), data);
  }
  return { status: 'ok', fits };
}

function projectContent(checked) {
  if (checked.status !== 'ok') return checked;
  return { status: 'ok', framework: checked.content.framework, schema: checked.content.schema, items: reader.listItems(checked.content).length };
}

async function profileExample({ bundle }) {
  if (typeof reader.readRecipe !== 'function') return refused('The pinned Catalog package has no recipe reader.');
  const parsed = reader.readRecipe(bytes(JSON.stringify(bundle.plugin)), bytes(JSON.stringify(bundle.recipe)));
  if (parsed.status !== 'ok') return parsed;
  const { records } = await loadApprovedCatalog();
  const recipe = parsed.recipe;
  const itemIds = new Set(recipe.members.filter(member => member.preTicked).map(member => member.item));
  for (const choice of Object.values(bundle.choices ?? {})) for (const id of choice) itemIds.add(id);
  // An example is written for one Catalog revision. When its pinned source is not the one loaded here, an item is
  // still named by the single loaded document that holds it, and the answer says the revision differs.
  let reresolved = 0;
  const items = [...itemIds].map(id => {
    const frameworkId = id.split('.')[0];
    const pinned = recipe.framework === frameworkId ? recipe.content : recipe.content?.[frameworkId];
    const holders = records ? [...records.entries()].filter(([, { content, bundled }]) => !bundled &&
      content.framework.id === frameworkId && reader.getItem(content, id).status === 'ok') : [];
    const matches = pinned ? holders.filter(([, { content }]) =>
      content.sources.some(entry => entry.repository === pinned.repository && entry.commit === pinned.commit)) : [];
    if (matches.length === 1) return `${matches[0][0]}/${id}`;
    if (!matches.length && holders.length === 1) { reresolved++; return `${holders[0][0]}/${id}`; }
    return `unresolved:${id}`;
  });
  return { status: 'ok', otherRevision: reresolved, profile: {
    format: 'aih-workbench-profile/1', id: recipe.id, name: bundle.title, description: bundle.outcome,
    firstTask: bundle.firstTask, items, clients: Object.keys(recipe.routes),
    files: bundle.files.map(({ path, text }) => ({ name: path, text, allowUpdates: false })),
  } };
}

function decoded(encoded, limit) {
  return boundedText(encoded, 4 * Math.ceil(limit / 3)) && /^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ? Buffer.from(encoded, 'base64') : null;
}

async function inspectRecipe({ recipe, plugin, client, source: origin, scope, choices }) {
  if (typeof reader.readRecipe !== 'function') return refused('The pinned Catalog package has no recipe reader.');
  const recipeBytes = decoded(recipe, 384 * 1024);
  const pluginBytes = decoded(plugin, 64 * 1024);
  if (!recipeBytes || !pluginBytes) return refused('Choose the recipe.json and its corresponding plugin.json.');
  const checked = reader.readRecipe(pluginBytes, recipeBytes);
  if (checked.status !== 'ok' || !client) return checked;
  const profile = toolProfile(client);
  if (!profile) return refused('No published Catalog tool profile for this target.');
  if (typeof origin?.repository !== 'string' || !/^[a-f0-9]{40}$/.test(origin.commit ?? '')) {
    return refused('Provide the exact Git repository and commit for the recipe plan.');
  }
  const { records } = await loadApprovedCatalog();
  if (!records) return refused('The public Catalog content reader is unavailable.');
  const docs = [...records.values()].filter(record => !record.bundled).map(record => record.content);
  const plan = reader.planRecipe(checked.recipe, docs, [profile], choices ?? {}, { scope: scopeOf(scope), source: origin });
  return { ...checked, plan };
}

async function compareRecipe({ recipe, plugin, source: origin, scope, choices, clients }) {
  if (typeof reader.readRecipe !== 'function') return refused('The pinned Catalog package has no recipe reader.');
  const recipeBytes = decoded(recipe, 384 * 1024), pluginBytes = decoded(plugin, 64 * 1024);
  if (!recipeBytes || !pluginBytes) return refused('Choose the recipe.json and its corresponding plugin.json.');
  const checked = reader.readRecipe(pluginBytes, recipeBytes);
  if (checked.status !== 'ok') return checked;
  if (typeof origin?.repository !== 'string' || !/^[a-f0-9]{40}$/.test(origin.commit ?? '')) {
    return refused('Provide the exact Git repository and commit for the recipe plan.');
  }
  const { records, catalogPin, pinnedDocuments } = await loadApprovedCatalog();
  if (!records) return refused('The public Catalog content reader is unavailable.');
  const pinned = [...records].filter(([digest, row]) => !row.bundled && (!catalogPin || pinnedDocuments.has(digest)));
  return recipeRoutes(checked, { contents: pinned.map(([, row]) => row.content), data: catalogPin ?? null },
    { clients, scope: scopeOf(scope), source: origin, choices });
}

function inspectQualification({ document }) {
  if (typeof reader.readQualification !== 'function') return refused('The pinned Catalog package has no qualification reader.');
  const value = decoded(document, 512 * 1024);
  return value ? reader.readQualification(value) : refused('Choose a Catalog qualification document.');
}

async function verifyContent({ encoded, path, hostProject }) {
  if (typeof reader.readContent !== 'function') return refused('The pinned Catalog package has no public content reader.');
  const uploaded = decoded(encoded, 2 * 1024 * 1024);
  if (uploaded) return projectContent(reader.readContent(uploaded));
  if (typeof path !== 'string' || !path.trim()) return refused('Choose a content document.');
  const target = await projectFolder(hostProject, path);
  if (!target || typeof catalogNode.readContentFile !== 'function') return refused('Choose a content document inside the configured project folder.');
  return projectContent(catalogNode.readContentFile(target.folder));
}

function parseInput({ input }) {
  if (typeof source.parseSourceLink !== 'function') return refused('The pinned Catalog package has no public source-link reader.');
  if (!boundedText(input, 2048) || !input.trim()) return refused('Enter a source link, folder or npm specification.');
  return source.parseSourceLink(input);
}

function reviewedSource(result, { localPath, subpath } = {}) {
  const files = result.files.map(file => ({ path: file.path, mode: file.mode, sha256: file.sha256, bytes: file.bytes?.length ?? 0 }));
  const identity = result.source.kind === 'local' ? { kind: 'local', path: localPath }
    : { ...result.source, ...(subpath ? { subpath } : {}) };
  const fingerprint = hash(JSON.stringify(files.toSorted((a, b) => a.path.localeCompare(b.path, 'en'))));
  const discovery = source.findItems(result.files, { framework: 'your-source', sourceId: 'input' });
  return { status: 'read', identity, fingerprint, integrity: result.integrity, files, skipped: result.skipped, discovery };
}

async function ownership(root, folder, files) {
  try {
    const { list } = await import('@aihq/core');
    if (typeof list !== 'function') return { status: 'unavailable' };
    const inventory = await list({ target: { project: root }, scope: 'project' });
    if (inventory.status !== 'ok') return { status: inventory.status };
    const names = new Set(files.map(file => resolve(folder, file.path)));
    const managed = inventory.entries.flatMap(entry => entry.members.flatMap(member => {
      const fullPath = resolve(root, member.path);
      return names.has(fullPath) ? [{ path: relative(folder, fullPath).split(sep).join('/'),
        owner: entry.managementId, state: member.state }] : [];
    }));
    const known = new Set(managed.map(entry => entry.path));
    const remaining = files.map(file => file.path).filter(path => !known.has(path));
    return { status: inventory.observation, managed,
      ...(inventory.observation === 'complete' ? { withoutReceipt: remaining } : { unchecked: remaining }) };
  } catch {
    return { status: 'unavailable' };
  }
}

async function acquireSource(request) {
  if (typeof catalogNode.readLocalSource !== 'function' || typeof catalogNode.fetchSource !== 'function' ||
      typeof source.findItems !== 'function') return refused('The pinned Catalog package does not publish source acquisition and discovery.');
  const parsed = parseInput(request);
  if (parsed.status !== 'recognised') return parsed;
  const { candidate } = parsed;
  if (candidate.kind === 'local') {
    const target = await projectFolder(request.hostProject, candidate.path);
    if (!target) return refused('Choose a folder inside the configured project folder.');
    const result = catalogNode.readLocalSource(target.folder);
    if (result.status !== 'ok') return result;
    const read = reviewedSource(result, { localPath: target.label });
    return { ...read, ownership: await ownership(target.root, target.folder, read.files) };
  }
  if (request.acquire !== true || !['git', 'npm'].includes(candidate.kind)) {
    return refused('Confirm the specific Git or npm acquisition first.');
  }
  if (candidate.kind === 'git' && !permittedPublicGit(candidate.repository)) return refused(publicGitReason);
  const registry = process.env.AIH_WORKBENCH_NPM_REGISTRY;
  const integrity = request.integrity;
  if (integrity !== undefined && !boundedText(integrity, 300)) return refused('Supply an npm SHA-512 integrity string.');
  const work = await mkdtemp(join(tmpdir(), 'aih-source-intake-'));
  try {
    const result = await catalogNode.fetchSource(candidate, {
      outDir: work, timeoutMs: 30_000,
      ...(candidate.kind === 'npm' ? { registry, integrity } : {}),
    });
    return result.status === 'ok' ? { ...reviewedSource(result, { subpath: candidate.subpath }), ...(candidate.kind === 'npm' && registry ? { registry } : {}) } : result;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function workspace(request) {
  if (!boundedText(request.text, 2 * 1024 * 1024)) return refused('Choose a workspace declaration smaller than 2 MiB.');
  const envelopeBytes = bytes(request.text);
  const opened = await readWorkspace({ envelopeBytes });
  if (opened.status !== 'ok') return { status: opened.status, diagnostics: opened.diagnostics };
  if (request.workspaceAction === 'export') {
    const exported = await exportWorkspace({ envelopeBytes });
    return exported.status === 'ok' ? { status: 'ok', text: Buffer.from(exported.value.envelopeBytes).toString('utf8') }
      : { status: exported.status, diagnostics: exported.diagnostics };
  }
  if (!['check', 'bind', 'verify'].includes(request.workspaceAction)) return opened;
  const target = await projectFolder(request.hostProject, request.path);
  if (!target) return refused('Choose a checkout inside the configured project folder.');
  const observed = await observeCheckout(target.folder);
  if (observed.status !== 'ok') return observed;
  // A selected subfolder could otherwise resolve to a checkout above the bound project.
  const checked = await projectFolder(request.hostProject, observed.value.root);
  if (!checked) return refused('The checkout root is outside the configured project folder.');
  if (request.workspaceAction === 'verify') {
    const bindings = opened.value.members.flatMap(member => member.bindings).concat(opened.value.detached);
    const ids = bindings.filter(binding => relative(binding.checkout.root, observed.value.root) === '').map(binding => binding.id);
    const verified = await verifyBindings({ envelopeBytes, observations: Object.fromEntries(ids.map(id => [id, observed.value])) });
    return verified.status === 'ok' ? { ...verified, value: verified.value.projection }
      : { status: verified.status, diagnostics: verified.diagnostics };
  }
  const input = { envelopeBytes, observation: observed.value, memberId: request.memberId };
  const plan = await planBinding(input);
  if (request.workspaceAction === 'check' || plan.status !== 'ok') return plan;
  if (request.confirmation?.observationSha256 !== plan.value.observationSha256) return refused('The checkout changed. Inspect it again before confirming.');
  const bound = await bindCheckout({ ...input, confirmation: request.confirmation, now: new Date().toISOString() });
  return bound.status === 'ok' ? { status: 'ok', value: bound.value.workspace, text: Buffer.from(bound.value.envelopeBytes).toString('utf8') }
    : { status: bound.status, diagnostics: bound.diagnostics };
}

const setupActions = {
  'inspect-item': inspectItem,
  'inspect-fit': inspectFit,
  'inspect-availability': inspectAvailability,
  'compare-profiles': clientProfiles,
  'compare-recipe': compareRecipe,
  'preview-selections': previewSelections,
  'verify-content': verifyContent,
  'check-record': checkRecord,
  'profile-example': profileExample,
  'inspect-recipe': inspectRecipe,
  'inspect-qualification': inspectQualification,
  'classify-source': parseInput,
  'acquire-source': acquireSource,
  workspace,
};

export function approvedSetup(request) {
  return Object.hasOwn(setupActions, request?.action) ? setupActions[request.action](request) : refused('Choose a supported setup action.');
}
