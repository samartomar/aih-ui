import { publicMessage } from './public-message.mjs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { permittedPublicGit, publicGitReason } from '../service/public-git.mjs';
import { checkedRecipe } from './project-request.mjs';
import { instructionsChange, instructionsFile, instructionsId, instructionsProblem } from './project-instructions.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const refuse = (reason, extra) => Object.assign(Error(reason), { refusal: { status: 'unavailable', reason, ...extra } });
const exactDigest = /^[a-f0-9]{64}$/;
const exactCommit = /^[a-f0-9]{40}$/;
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !value.includes('\0');
const ids = value => Array.isArray(value) && value.length <= 256 && value.every(id => text(id, 300));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Browser input: an operation names at most one of a recipe, an own folder or authored instructions.
export function readProjectOptions(input) {
  const { copy, names, recipe, folder, instructions, acquire, item, removalChoice } = input ?? {};
  const valid = (copy === undefined || typeof copy === 'boolean') && (acquire === undefined || typeof acquire === 'boolean') &&
    (names === undefined || (record(names) && Object.keys(names).length <= 64 &&
      Object.entries(names).every(([id, name]) => text(id, 300) && text(name, 80) && name))) &&
    (recipe === undefined || checkedRecipe(recipe)) &&
    (folder === undefined || (record(folder) && text(folder.path, 1024) && folder.path &&
      (folder.items === undefined || ids(folder.items)))) &&
    (instructions === undefined || !instructionsProblem(instructions)) &&
    (item === undefined || text(item, 300)) &&
    (removalChoice === undefined || ['remove-plugin', 'switch-off'].includes(removalChoice)) &&
    [recipe, folder, instructions].filter(value => value !== undefined).length <= 1;
  return valid ? { copy, names, recipe: recipe && checkedRecipe(recipe), folder, instructions, acquire: acquire === true, item, removalChoice } : null;
}

export const authoredOperation = options => Boolean(options?.recipe || options?.folder || options?.instructions);

async function containedFolder(project, path) {
  const root = await realpath(project);
  const folder = await realpath(resolve(root, path)).catch(() => null);
  const inside = folder && relative(root, folder);
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw refuse('Choose a folder inside the configured project folder.');
  }
  return { folder, label: inside.split(sep).join('/') };
}

function folderFingerprint(files) {
  const rows = files.map(file => ({ path: file.path, mode: file.mode, sha256: file.sha256, bytes: file.bytes?.length ?? 0 }));
  return hash(JSON.stringify(rows.toSorted((a, b) => a.path.localeCompare(b.path, 'en'))));
}

// Own content is planned with no data pin. Its identity is the fingerprint of the folder's exact files.
export async function readOwnFolder(modules, project, { path }) {
  const target = await containedFolder(project, path);
  const [catalogNode, catalogSource, producer] = await Promise.all([modules.catalogNode(), modules.catalogSource(), modules.producer()]);
  const read = catalogNode.readLocalSource(target.folder);
  if (read.status !== 'ok') throw refuse(read.reason ?? read.code ?? 'Catalog could not read this folder.');
  const found = catalogSource.findItems(read.files, { framework: 'own-content', sourceId: 'local' });
  if (!found.items?.length) throw refuse('Catalog found no items in this folder.');
  const built = await producer.buildContent(read.source, read.files, found.items, { framework: 'own-content', sourceId: 'local' });
  if (built.status !== 'ok') throw refuse(built.reason ?? built.problems?.[0]?.message ?? 'Catalog could not read the items in this folder.');
  const supplied = [...read.files.map(file => ({ ...file, sourceId: 'local', sourcePath: file.path })),
    ...built.generated.map(file => ({ sourceId: 'own-content-generated', sourcePath: file.path, sha256: file.sha256, bytes: file.bytes }))];
  return { content: built.content, supplied,
    source: { kind: 'local', path: target.label, fingerprint: folderFingerprint(read.files) } };
}

function clientProfile(planning, client) {
  const profile = planning.profiles.get(client);
  if (!profile) throw refuse('Choose a CLI target with a published Catalog profile.');
  return profile;
}

/** Plans one operation for one or more clients. Nothing is read from the network and nothing is written. */
export async function planProjectOperation(modules, { source, items, clients, project, scope, options }) {
  const { planning } = source;
  const profiles = planning ? clients.map(client => clientProfile(planning, client)) : [];
  const placement = { scope, ...(options.copy !== undefined && { copy: options.copy }), ...(options.names && { names: options.names }) };
  if (options.folder) {
    const own = await readOwnFolder(modules, project, options.folder);
    const available = own.content.items.map(item => item.id);
    const selected = options.folder.items?.length ? options.folder.items : available;
    if (selected.some(id => !available.includes(id))) throw refuse('Choose items found in this folder.');
    const plan = modules.reader.planInstall(selected, [own.content], profiles, { ...placement, data: null });
    return { parts: { plan, profiles, contents: [own.content], files: [] }, supplied: own.supplied, source: own.source, selected,
      available: own.content.items.map(({ id, kind, name }) => ({ id, kind, name })) };
  }
  // The prepared Catalog plans every single-client request. Several clients are planned together only to compare them.
  if (clients.length === 1) {
    const { response, requestParts } = options.recipe ? source.prepareRecipe(options.recipe, clients[0], scope, placementOptions(options))
      : source.prepareSelection(items, clients[0], undefined, [], scope, placementOptions(options));
    return { parts: requestParts ?? { plan: response.plan, profiles, contents: planning?.contents ?? [], files: [] }, members: response.members,
      source: { kind: 'catalog', ...planning?.data }, ...(options.recipe && { recipe: response.plan.recipe ?? null }) };
  }
  const selected = source.selectedIds(items);
  const plan = modules.reader.planInstall(selected, planning.contents, profiles, { ...placement, data: planning.data });
  return { parts: { plan, profiles, contents: planning.contents, files: [] }, source: { kind: 'catalog', ...planning.data } };
}

const placementOptions = ({ copy, names }) => ({ ...(copy !== undefined && { copy }), ...(names && { names }) });

const fileOperations = new Set(['write', 'merge', 'link', 'fetch']);

// A framework's own setup, cloned at an exact revision and run. Core reviews it here and nothing holds that review.
const isSetup = step => step?.op === 'upstream-setup';

/** Why this plan cannot be prepared here, or null. Programs other than a reviewed native plugin need their own review. */
export function projectPlanReason(plan, { scope, plugins = false, setups = false }) {
  if (plan?.status !== 'ok' || !plan.plan.length) return 'A complete placement plan is required.';
  // Its review alone starts no client and no setup. Other steps could fetch files or ask a client.
  const alone = setups && plan.plan.every(isSetup);
  for (const step of plan.plan) {
    if (step.op === 'plugin' && plugins) continue;
    if (!fileOperations.has(step.op) && !alone) return 'This plan requires actions beyond verified files, settings and reviewed plugin commands.';
    if (step.root !== scope) return scope === 'project' ? 'This plan changes user-wide files. Choose the user scope to review it.'
      : 'This plan changes project files. Choose the project scope to review it.';
  }
  return null;
}

function sourceRecord(contents, id) {
  const found = contents.flatMap(content => content.sources.filter(source => source.id === id)
    .map(source => ({ ...source, framework: content.framework.id })));
  return found.length && found.every(value => value.repository === found[0].repository && value.commit === found[0].commit) ? found[0] : null;
}

const stepSource = step => step.from ?? (step.op === 'fetch'
  ? { sourceId: step.source, sourcePath: step.sourcePath, sha256: step.sha256, item: step.item } : null);

function acquisition(source, sourcePath, data) {
  if (source?.kind === 'git' && exactCommit.test(source.commit ?? '')) {
    return { repository: source.repository, commit: source.commit, subpath: source.subpath, path: sourcePath };
  }
  // Catalog keeps the bytes it authored or generated beside its content document, at the same data revision.
  if (source?.kind === 'authored' && data) {
    const folder = 'data/' + source.framework + (source.id === source.framework + '-generated' ? '/generated' : '/authored/' + source.id);
    return { repository: data.repository, commit: data.commit, subpath: folder, path: sourcePath };
  }
  return null;
}

/** Each source byte a plan names, verified against the plan's own digest before Core sees it. */
export async function verifiedPlanFiles(modules, { parts, supplied = [], prepared, staging, acquire, data }) {
  const { reader } = modules;
  const hasPrepared = typeof prepared === 'string' && isAbsolute(prepared);
  const refs = new Map();
  for (const step of parts.plan.plan) {
    // Core checks a settings entry against the item's own pinned files, which the step does not name.
    const own = step.op === 'merge' && !step.from && step.item
      ? parts.contents.flatMap(content => content.items).find(item => item.id === step.item)?.files ?? [] : [];
    for (const ref of [stepSource(step), ...own]) if (ref) refs.set(JSON.stringify([ref.sourceId, ref.sourcePath]), ref);
  }
  let cache;
  const readCache = async () => cache ??= await readFile(join(prepared, 'source-cache.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const fetched = new Map();
  const files = [];
  const mismatch = ref => refuse('The source file ' + ref.sourcePath + ' differs from the bytes this plan records. Nothing was prepared.',
    { code: 'source-mismatch', diagnostics: [{ code: 'source-mismatch', path: ref.sourcePath, message: 'Expected SHA-256 ' + ref.sha256 }] });
  for (const ref of refs.values()) {
    if (!exactDigest.test(ref.sha256)) throw refuse('A planned source file has no exact digest.');
    let bytes = supplied.find(file => file.sourceId === ref.sourceId && file.sourcePath === ref.sourcePath)?.bytes ??
      (ref.sourceId === 'aih' ? reader.aihContent.files.find(file => file.sourcePath === ref.sourcePath)?.bytes : undefined);
    if (!bytes && hasPrepared) {
      bytes = await readFile(join(prepared, 'catalog-materials', ref.sha256)).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
    }
    const source = sourceRecord(parts.contents, ref.sourceId);
    if (!bytes && source && hasPrepared) {
      const value = await readCache();
      if (value.source && value.source.repository === source.repository && value.source.commit === source.commit) {
        const encoded = value.files?.find(file => file.path === ref.sourcePath)?.bytes?.data;
        if (typeof encoded === 'string') bytes = Buffer.from(encoded, 'base64');
      }
    }
    if (!bytes) {
      const origin = acquisition(source, ref.sourcePath, data);
      if (!origin) throw refuse('The source of ' + ref.sourcePath + ' has no verified Git revision in this Catalog.');
      if (!acquire) {
        throw refuse('The pinned source files are unavailable in the configured local cache. Allow fetching them at their recorded revision, then prepare again.',
          { code: 'source-missing', acquisition: { repository: origin.repository, commit: origin.commit } });
      }
      if (!permittedPublicGit(origin.repository)) throw refuse(publicGitReason);
      const key = JSON.stringify([origin.repository, origin.commit, origin.subpath ?? null]);
      if (!fetched.has(key)) {
        const outDir = join(staging, 'acquisition');
        await mkdir(outDir, { recursive: true });
        const result = await (await modules.catalogNode()).fetchSource({ kind: 'git', repository: origin.repository, ref: origin.commit,
          ...(origin.subpath && { subpath: origin.subpath }) }, { outDir, timeoutMs: 120_000 });
        if (result.status !== 'ok' || result.source?.commit !== origin.commit) {
          throw refuse('The pinned source could not be fetched at its recorded revision. Nothing was prepared.',
            { diagnostics: result.reason ? [{ message: result.reason }] : [] });
        }
        fetched.set(key, result.files);
      }
      bytes = fetched.get(key).find(file => file.path === origin.path)?.bytes;
      if (!bytes) throw mismatch(ref);
    }
    if (hash(bytes) !== ref.sha256) throw mismatch(ref);
    files.push({ sourceId: ref.sourceId, sourcePath: ref.sourcePath, sha256: ref.sha256, bytes: Buffer.from(bytes) });
  }
  return files;
}

/** The reviewer's view of each planned step: where it lands, which clients it serves and its exact source bytes. */
export function describePlan(plan, contents) {
  return (plan.plan ?? []).map((step, index) => {
    const ref = stepSource(step);
    const source = ref && sourceRecord(contents, ref.sourceId);
    return { step: index, op: step.op, root: step.root, path: step.path ?? step.file, key: step.key, format: step.format,
      to: step.to, clis: step.clis ?? (step.cli ? [step.cli] : []), items: [...new Set([step.item, ...(step.items ?? [])].filter(Boolean))],
      ...(ref && { source: { id: ref.sourceId, path: ref.sourcePath, sha256: ref.sha256, kind: source?.kind,
        repository: source?.repository, commit: source?.commit } }),
      ...(step.render && { render: step.render.name, profiles: step.render.profiles ??
        (step.render.profile ? [{ id: step.render.profile, version: step.render.version }] : []) }),
      ...(step.path?.startsWith('.aihq/notices/') && { notice: true }),
      ...(step.route && { route: step.route }), ...(step.contains && { contains: step.contains }) };
  });
}

/** The documents a plan names, with Catalog's own library content when the plan places any of it. */
export function planContents(reader, { plan, contents }) {
  const used = (plan.plan ?? []).some(step => step.from?.sourceId === 'aih' || [step.item, ...(step.items ?? [])].some(id => id?.startsWith('aih.')));
  return used && !contents.some(content => content.framework?.id === 'aih') ? [...contents, reader.aihContent.content] : contents;
}

function altered(bytes) {
  const copy = Buffer.from(bytes);
  if (!copy.length) return Buffer.from('changed');
  copy[0] ^= 1;
  return copy;
}

/** Renders every rendered step twice, then checks that Catalog refuses altered source bytes and another profile version. */
export function checkRenderedSteps(reader, { parts, files }) {
  return parts.plan.plan.flatMap((step, index) => {
    if (!step.render || !step.from) return [];
    const render = (profiles, sources) => reader.renderStep(step, parts.contents, profiles, sources);
    const first = render(parts.profiles, files);
    const second = render(parts.profiles, files);
    const changedFiles = files.map(file => file.sourceId === step.from.sourceId && file.sourcePath === step.from.sourcePath
      ? { ...file, bytes: altered(file.bytes) } : file);
    const otherProfiles = parts.profiles.map(profile => ({ ...profile, version: profile.version + 1 }));
    const outcome = result => ({ status: result.status, code: result.code ?? result.reason ?? result.problems?.[0]?.reason });
    const versions = profiles => profiles.map(({ id, version }) => ({ id, version }));
    return [{ step: index, path: step.path ?? step.file, item: step.item, render: step.render.name,
      profiles: versions(parts.profiles), sourceSha256: step.from.sha256,
      status: first.status, sha256: first.sha256, repeatedSha256: second.sha256,
      identical: first.status === 'ok' && second.status === 'ok' && Buffer.from(first.bytes).equals(Buffer.from(second.bytes)),
      alteredSource: outcome(render(parts.profiles, changedFiles)),
      otherProfile: { ...outcome(render(otherProfiles, files)), versions: versions(otherProfiles) } }];
  });
}

/** A complete Core request for one reviewed operation, or a thrown refusal. */
export async function buildProjectRequest(modules, { source, items, client, project, scope, options, prepared, staging, common,
  inputs, resolutions, managementId }) {
  if (options.instructions) {
    if (scope !== 'project') throw refuse('Project instructions are placed in the project folder.');
    const file = instructionsFile(clientProfile(source.planning, client));
    if (!file) throw refuse('The published profile for this CLI names no project entry file.');
    const id = instructionsId(file);
    if (managementId && managementId !== id) throw refuse('Choose the project instructions this CLI owns.');
    return { request: { ...common, schema: 'urn:aihq:core:change-request:0.1.0', changes: [{ managementId: id,
      change: instructionsChange(file), inputs: { text: options.instructions.text }, requires: [] }], ...(resolutions && { resolutions }) },
    entryFile: file };
  }
  const planned = await planProjectOperation(modules, { source, items, clients: [client], project, scope, options });
  const { plan } = planned.parts;
  const reason = projectPlanReason(plan, { scope, plugins: Boolean(options.recipe), setups: Boolean(options.recipe) && managementId === undefined });
  if (reason) throw refuse(plan.reason ?? reason, { plan, diagnostics: plan.problems ?? [] });
  const files = await verifiedPlanFiles(modules, { parts: planned.parts, supplied: planned.supplied, prepared, staging,
    acquire: options.acquire, data: source.planning?.data });
  // A mixed plan also places Catalog's own duplicate report and resolver, which its library content documents.
  const contents = planContents(modules.reader, planned.parts);
  // Core runs the installed client's version command for every profile it is given, and proving a recipe needs those
  // profiles. A setup that is only read names neither, so preparing its review starts no client.
  const reviewOnly = plan.plan.some(isSetup);
  const { recipeProof, ...unproven } = planned.parts;
  const parts = reviewOnly ? { ...unproven, profiles: [] } : planned.parts;
  return {
    ...(reviewOnly && { reviewOnly }),
    request: { ...parts, contents, ...common, schema: 'urn:aihq:core:plan-request:0.1.0', files,
      ...(inputs && { inputs }), ...(resolutions && { resolutions }) },
    operations: describePlan(plan, contents), planSource: planned.source, recipe: planned.recipe, members: planned.members,
    // Own folders can change after the review. The reviewed identity is checked again before Apply.
    ...(options.folder && { recheck: async () => {
      const now = await readOwnFolder(modules, project, options.folder).catch(() => null);
      return now?.source.fingerprint === planned.source.fingerprint;
    } }),
  };
}

function selectedItems(source, items) {
  const chosen = new Set(source.selectedIds(items));
  return source.planning.contents.flatMap(content => content.items.filter(item => chosen.has(item.id)).map(item => ({
    id: item.id, kind: item.kind, framework: content.framework.id, userOnly: item.userOnly === true,
    editions: Object.keys(item.editions ?? {}), agent: item.agent, dependencies: item.dependencies ?? [],
    references: item.references ?? [], pathReferences: item.pathReferences ?? [],
    notices: content.sources.flatMap(entry => entry.notices.filter(notice => entry.noticesFor?.includes(item.id) ||
      item.files.some(file => file.sourceId === entry.id && (notice.covers === '/' || file.sourcePath.startsWith(notice.covers + '/'))))
      .map(notice => ({ source: entry.id, path: notice.sourcePath, sha256: notice.sha256, covers: notice.covers }))),
  })));
}

/** A read-only comparison of one selection for several clients, with Catalog's own reports. */
export async function previewProjectOperation(modules, { source, items, clients, project, scope, options, admit }) {
  const rows = [];
  for (const client of clients) {
    const planned = await planProjectOperation(modules, { source, items, clients: [client], project, scope, options });
    const { plan } = planned.parts;
    const profile = source.planning.profiles.get(client);
    rows.push({ client, plan, operations: describePlan(plan, planned.parts.contents), source: planned.source,
      ...(planned.available && { available: planned.available }), ...(planned.recipe && { recipe: planned.recipe }),
      profile: { version: profile.version, checkedWith: profile.checkedWith, userOnly: profile.userOnly, agentFile: profile.agentFile,
        hookEvents: profile.hookEvents, editionPlaces: profile.editionPlaces, mcp: profile.places?.mcp, mcpFile: profile.mcpFile,
        unsupported: profile.unsupported, plugins: profile.plugins, localPlugins: profile.localPlugins },
      ...(admit && { admission: await admit({ client, parts: planned.parts }) }) });
  }
  let combined;
  if (clients.length > 1 && !options.recipe) {
    const { parts } = await planProjectOperation(modules, { source, items, clients, project, scope, options });
    combined = { plan: parts.plan, operations: describePlan(parts.plan, parts.contents) };
  }
  return { status: 'ready', scope, clients: rows, ...(combined && { combined }),
    ...(!options.folder && !options.recipe && { items: selectedItems(source, items) }) };
}

export const operationRefusal = error => error?.refusal ??
  { status: 'unavailable', reason: publicMessage(error, 'The operation could not be prepared.') };

/** Catalog's other public entries are opened only by the operations that read a source. */
export function operationModules(loadPublic, consumer, reader) {
  const open = entry => loadPublic(consumer, '@aihq/catalog', entry).then(({ api }) => api);
  return { reader, catalogNode: () => open('./node'), catalogSource: () => open('./source'), producer: () => open('./producer') };
}

/** Every catalog item a request places, contains or needs that the organization policy does not permit for this client. */
export function unpermittedItems(source, { plan, profiles, contents }, selection, client, options) {
  if (options.folder || options.instructions || !plan) return [];
  const permitted = selection?.permittedClients;
  if (!permitted && !options.recipe) return [];
  const pending = [...new Set(plan.plan.flatMap(step => [step.item, ...(step.items ?? []), ...(step.contains ?? [])]).filter(id => id && !id.startsWith('aih.')))];
  // A whole plugin, or a framework's own setup, is every recorded item of its framework: none of them is placed without its own permit.
  for (const step of plan.plan) if (step.op === 'plugin' || isSetup(step)) for (const content of contents) if (content.framework.id === step.framework) {
    pending.push(...content.items.filter(item => item.kind !== 'hook' || plan.plan.some(row => row.item === item.id)).map(item => item.id));
  }
  const seen = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(source.catalog?.items.find(item => item.id === id)?.dependencies ?? []));
  }
  const refused = [...seen].filter(id => !permitted?.[id]?.includes(client)).sort();
  return options.recipe && !seen.size ? [plan.recipe?.id ?? 'recipe'] : refused;
}

export const reviewDetails = built => built ? {
  ...(built.operations && { operations: built.operations }), ...(built.planSource && { planSource: built.planSource }),
  ...(built.recipe && { recipe: built.recipe }), ...(built.members && { members: built.members }), ...(built.entryFile && { entryFile: built.entryFile }),
} : {};

/** Core's removal request. A plugin member needs the person's choice: the whole plugin or, where supported, switching it off. */
export function removalSelection(managementId, client, { item, removalChoice } = {}, ownInstructions) {
  // Core records no client for an authored change, so its one owner is this project.
  const owner = managementId === ownInstructions ? { managementId } : { managementId, clis: [client] };
  return { removals: [item ? { managementId, item } : owner],
    ...(item && removalChoice && { resolutions: [{ managementId, item, choice: removalChoice }] }) };
}

/** The management id of the shared instructions block in this client's project entry file, or null. */
export async function clientInstructions(catalog, client) {
  const source = await catalog();
  const file = instructionsFile(source?.planning?.profiles.get(client));
  return file ? instructionsId(file) : null;
}

export async function renderedClients(modules, { clients, prepared, staging, ...shared }) {
  const rows = [];
  for (const client of clients) {
    const { parts, supplied } = await planProjectOperation(modules, { ...shared, clients: [client] });
    const reason = projectPlanReason(parts.plan, { scope: shared.scope, plugins: Boolean(shared.options.recipe) });
    if (reason) throw refuse(reason, { plan: parts.plan });
    const files = await verifiedPlanFiles(modules, { parts, supplied, prepared, staging, acquire: shared.options.acquire,
      data: shared.source.planning.data });
    rows.push({ client, steps: checkRenderedSteps(modules.reader, { parts, files }) });
  }
  return { status: 'ready', clients: rows };
}

/** Removing a whole plugin for one of its items names no client, so it would also release what other owners hold. */
export const sharedPluginRemoval = (claim, client, project, { item, removalChoice } = {}) =>
  Boolean(item && removalChoice === 'remove-plugin' && (!claim.claims?.length ||
    claim.claims.some(owner => owner.cli !== client || owner.project !== project)));
