// Authored changes for a personal project: read a local source folder, review the exact Core change it declares,
// apply it, update it from a changed revision, and remove it. Every review is bound to the source folder's digest, the
// project folder's identity and one Workbench session; a source that changed after the review is refused before Core runs.
import { publicMessage } from './public-message.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { applyRefusal, changeProgram, preparedLimit } from './apply-guard.mjs';
import { projectLock, replacedInputs } from './project-lock.mjs';
import { requestScope, reviewOnly } from './project-request.mjs';
import { preparedReview, projectInventory, reviewMatches, reviewOutcome } from './project-review.mjs';
import { changeRecoveryReviewMatches, changeRecoverySetMatches, folderIdentity, knownRecoveryRun, noInterruption, originalUnavailable,
  reconcileRecoveryRemovals, removalUnconfirmed, separatedSelection } from './recovery-records.mjs';

export const MANIFEST = 'aih-changes.json';
const MANIFEST_FORMAT = 'aih-workbench-changes/1';
const LIMITS = { files: 64, fileBytes: 256 * 1024, totalBytes: 2 * 1024 * 1024, changes: 16 };
const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const unavailable = reason => ({ status: 'unavailable', reason });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const safePath = path => typeof path === 'string' && isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
const relativeSource = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !isAbsolute(value) &&
  !/[\\:\0]/.test(value) && !value.split('/').some(part => part === '..' || part === '');

async function readTree(folder) {
  const files = [];
  let total = 0;
  const walk = async directory => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw Object.assign(new Error('Links are not read from a change source.'), { code: 'LINK' });
      if (entry.isDirectory()) { await walk(path); continue; }
      if (!entry.isFile()) continue;
      if (files.length >= LIMITS.files) throw Object.assign(new Error('A change source holds at most ' + LIMITS.files + ' files.'), { code: 'LIMIT' });
      const handle = await open(path, 'r');
      try {
        const info = await handle.stat();
        if (info.size > LIMITS.fileBytes || (total += info.size) > LIMITS.totalBytes) throw Object.assign(new Error('A change source file is too large.'), { code: 'LIMIT' });
        const bytes = Buffer.alloc(info.size);
        if (info.size) await handle.read(bytes, 0, info.size, 0);
        files.push({ path: relative(folder, path).split(sep).join('/'), bytes });
      } finally { await handle.close(); }
    }
  };
  await walk(folder);
  return files;
}

const targetText = target => target ? [target.root, ...(target.segments ?? []).map(slot => 'literal' in slot ? String(slot.literal) : '{' + slot.input + '}')].join('/') : null;
const staticPath = target => target?.segments?.every(slot => 'literal' in slot) ? target.segments.map(slot => String(slot.literal)).join('/') : null;

// A change reaches this account, not only the project, when the request, the document or the reviewed effect says so.
export function changeScope(requested, rows, review) {
  const account = requested === 'user' || rows.some(row => row?.targets?.includes('user') ||
    row?.operations?.some(operation => operation.scope === 'user')) || review?.scope === 'user' || review?.steps?.some(step => step.root === 'user');
  return account ? 'user' : 'project';
}

export function createInstalledChanges({ consumer, project, onApplied, recoveryRecords }) {
  let modules, review, generation = 0;
  const lock = projectLock(project);
  const load = () => modules ??= Promise.all([
    loadPublic(consumer, '@aihq/core', '.'),
    loadPublic(consumer, '@aihq/core', './contracts'),
  ]);
  const bind = async (core, contracts) => checkProjectFolder(project, {
    coreState: { resolveStateLocation: core.resolveStateLocation, stateLocation: contracts.stateLocation },
  });

  async function sourceFolder(bound, path) {
    if (!relativeSource(path)) return { reason: 'Use a source folder path inside the configured project.' };
    const folder = resolve(bound.project, ...path.split('/'));
    let missing = false;
    const real = await realpath(folder).catch(error => { missing = error.code === 'ENOENT'; return null; });
    const inside = real && relative(bound.project, real);
    if (!real || !inside || inside.startsWith('..') || isAbsolute(inside)) return { missing, reason: 'Choose an existing folder inside the configured project.' };
    if (!(await lstat(real)).isDirectory()) return { reason: 'Choose a folder.' };
    return { folder: real };
  }

  // Reads and checks the source without any Core preparation. Every claim in the result is derived from the bytes read here.
  async function inspectSource(core, contracts, bound, path) {
    const located = await sourceFolder(bound, path);
    if (!located.folder) return { ...unavailable(located.reason), ...(located.missing && { missing: true }) };
    let files;
    try { files = await readTree(located.folder); } catch (error) { return unavailable(error.code ? error.message : 'The source folder could not be read.'); }
    const byPath = new Map(files.map(file => [file.path, file]));
    const digest = sha(JSON.stringify(files.map(file => [file.path, sha(file.bytes)])));
    const summary = { status: 'read', path, digest, files: files.map(file => ({ path: file.path, sha256: sha(file.bytes), bytes: file.bytes.length })) };
    const manifestFile = byPath.get(MANIFEST);
    if (!manifestFile) return { ...summary, status: 'no-declaration', reason: `This folder has no ${MANIFEST}. Declare the Core changes it holds before reviewing them.` };
    let manifest;
    try { manifest = JSON.parse(manifestFile.bytes.toString('utf8')); } catch { return { ...summary, status: 'invalid', reason: `${MANIFEST} is not valid JSON.` }; }
    if (manifest?.format !== MANIFEST_FORMAT || !Array.isArray(manifest.changes) || !manifest.changes.length || manifest.changes.length > LIMITS.changes) {
      return { ...summary, status: 'invalid', reason: `${MANIFEST} must declare format ${MANIFEST_FORMAT} and 1 to ${LIMITS.changes} changes.` };
    }
    const problems = [];
    const changes = [];
    for (const entry of manifest.changes) {
      const row = { managementId: entry?.managementId, file: entry?.file, requires: Array.isArray(entry?.requires) ? entry.requires : [], inputs: entry?.inputs ?? {} };
      changes.push(row);
      if (!ID.test(row.managementId ?? '') || !relativeSource(row.file) || !byPath.has(row.file) ||
          !row.requires.every(id => typeof id === 'string' && ID.test(id)) || typeof row.inputs !== 'object' || Array.isArray(row.inputs)) {
        row.problem = 'Declare a management ID, a change file in this folder, and its requirements.';
        continue;
      }
      let document;
      try { document = JSON.parse(byPath.get(row.file).bytes.toString('utf8')); } catch { row.problem = 'This change file is not valid JSON.'; continue; }
      const valid = contracts.validateChange(document);
      if (valid.status !== 'ok') { row.problem = valid.problems?.[0]?.message ?? 'Core does not accept this change document.'; continue; }
      const identity = await contracts.deriveChangeIdentity({ change: document });
      row.document = document;
      row.identity = identity.status === 'ok' ? identity.changeIdentity : null;
      row.declaredInputs = Object.entries(document.inputs).map(([name, spec]) => ({ name, type: spec.type, required: spec.required, sensitive: spec.sensitive === true,
        value: Object.hasOwn(row.inputs, name) ? (spec.sensitive ? '[withheld]' : row.inputs[name]) : (spec.default ?? null) }));
      row.refused = changeProgram(document);
      row.sensitive = row.declaredInputs.some(input => input.sensitive);
      row.targets = document.targets;
      row.operations = document.operations.map(operation => ({ id: operation.id, kind: operation.kind, scope: operation.scope, purpose: operation.purpose,
        target: targetText(operation.target), path: staticPath(operation.target), requires: operation.requires }));
      row.materials = document.materials.map(material => {
        const local = material.source?.kind === 'local' ? byPath.get(material.path) : undefined;
        const observed = local ? sha(local.bytes) : null;
        return { id: material.id, path: material.path, sha256: material.sha256, byteLength: material.byteLength, source: material.source?.kind,
          state: material.source?.kind !== 'local' ? 'not-read' : !local ? 'missing' : observed === material.sha256 && local.bytes.length === material.byteLength ? 'matches' : 'differs' };
      });
    }
    const ids = changes.map(row => row.managementId);
    if (new Set(ids).size !== ids.length) problems.push('A management ID is declared twice.');
    for (const row of changes) for (const id of row.requires) if (!ids.includes(id)) problems.push(`${row.managementId} requires ${id}, which this source does not declare.`);
    const groups = Array.isArray(manifest.groups) ? manifest.groups.filter(group => ID.test(group?.id ?? '') && Array.isArray(group.members) && group.members.every(id => ids.includes(id))) : [];
    if ((manifest.groups ?? []).length !== groups.length) problems.push('A named group names a change this source does not declare.');
    // Material bytes that do not match the change's declaration are visible here and refused by Core at preparation.
    const ownership = await ownershipOf(core, bound, changes);
    return { ...summary, changes: changes.map(({ document, ...row }) => row), groups, problems, ownership,
      declaration: { format: manifest.format, sha256: sha(manifestFile.bytes) }, _documents: new Map(changes.map(row => [row.managementId, row])) };
  }

  async function ownershipOf(core, bound, changes) {
    const inventory = await projectInventory(core, bound.project, 'project').catch(() => ({ status: 'unavailable' }));
    if (inventory.status !== 'ready') return { status: 'unavailable', targets: [] };
    const members = new Map();
    for (const entry of inventory.entries) for (const member of entry.members) members.set(resolve(member.path).toLowerCase(), { owner: entry.managementId, state: member.state });
    const targets = [];
    for (const row of changes) for (const operation of row.operations ?? []) {
      if (operation.path === null || operation.path === undefined) continue;
      const absolute = resolve(bound.project, ...operation.path.split('/'));
      const owned = members.get(absolute.toLowerCase());
      const exists = await lstat(absolute).then(() => true, () => false);
      targets.push({ managementId: row.managementId, operation: operation.id, kind: operation.kind, path: operation.path,
        ownership: owned ? { status: 'managed', owner: owned.owner, state: owned.state } : { status: exists ? 'user-owned' : 'absent' } });
    }
    return { status: inventory.observation, targets };
  }

  function clean(read) { const { _documents, ...rest } = read; return rest; }

  async function read({ path, binding }) {
    if (!safePath(project) || binding !== project) return unavailable('Confirm the project folder configured on the host.');
    if (lock.busy) return unavailable('A different project operation is in progress.');
    try {
      const [{ api: core }, { api: contracts }] = await load();
      const bound = await bind(core, contracts);
      if (bound.status !== 'ok') return unavailable(bound.reason);
      return clean(await inspectSource(core, contracts, bound, path));
    } catch { return unavailable('The change source could not be read.'); }
  }

  async function prepare({ path, binding, session, scope = 'project', expectedDigest, operation = 'install', include, omit = [], resolutions }, interrupted) {
    if (!safePath(project) || binding !== project) return unavailable('Confirm the project folder configured on the host.');
    if (scope !== requestScope(scope)) return unavailable('Choose a project or user scope.');
    if (!['install', 'update', 'remove'].includes(operation)) return unavailable('Choose install, update or remove.');
    if (lock.busy) return unavailable('A different project operation is in progress.');
    lock.busy = true;
    review = undefined;
    const began = generation;
    try {
      const [{ api: core }, { api: contracts }] = await load();
      for (const name of ['prepare', 'apply', 'prepareUpdate', 'prepareRemoval', 'list']) if (typeof core[name] !== 'function') return unavailable('The installed Core does not publish ' + name + '.');
      const bound = await bind(core, contracts);
      if (bound.status !== 'ok' || !safePath(bound.project)) return unavailable(bound.reason ?? 'The project folder is unavailable.');
      const directory = await stat(bound.project, { bigint: true });
      const inventory = await projectInventory(core, bound.project, 'project');
      const installed = inventory.entries ?? [];
      if (interrupted) {
        const { managementId, record } = interrupted;
        const entry = installed.find(row => row.managementId === managementId && row.installState === 'interrupted');
        if (inventory.observation !== 'complete' || !entry?.change || entry.clis?.length ||
            entry.claims?.some(claim => claim.project !== bound.project || claim.cli !== null)) return noInterruption();
        if (operation === 'remove') {
          const controls = { logging: 'off' };
          const result = await core.prepareRemoval({ target: { project: bound.project }, scope: 'project', removals: [{ managementId }] }, controls);
          return holdReview(result, { session, bound, directory, controls, operation, began, recoveryRecord: record, removedId: managementId });
        }
        if (record.folder !== folderIdentity(bound.project, directory) || !knownRecoveryRun(record, entry)) return originalUnavailable();
        const remaining = reconcileRecoveryRemovals(record, inventory);
        if (!remaining) return removalUnconfirmed();
        if (!changeRecoverySetMatches(remaining, inventory)) return originalUnavailable();
        interrupted = { ...interrupted, record: remaining };
        include = include.filter(id => !remaining.removed?.includes(id));
      }
      const read = await inspectSource(core, contracts, bound, path);
      if (read.status !== 'read') return clean(read);
      if (typeof expectedDigest !== 'string' || expectedDigest !== read.digest) {
        return { status: 'changed', reason: 'The source folder changed after you read it. Read it again before preparing.', path, digest: read.digest, previousDigest: expectedDigest };
      }
      if (read.problems.length || read.changes.some(row => row.problem)) return { status: 'invalid', reason: 'Resolve the declaration problems first.', problems: read.problems, changes: read.changes.filter(row => row.problem) };
      const ids = read.changes.map(row => row.managementId);
      const chosen = include === undefined ? ids : include;
      if (!Array.isArray(chosen) || chosen.some(id => !ids.includes(id)) || new Set(chosen).size !== chosen.length) return unavailable('Choose changes this source declares.');
      let controls = { logging: 'off', materialRoots: {} };
      const documents = read._documents;
      const removed = interrupted?.record?.removed ?? [];
      const dependencies = [...new Set(chosen.flatMap(id => documents.get(id).requires).filter(id => removed.includes(id)))];
      if (dependencies.length) return separatedSelection(dependencies);
      for (const id of chosen) {
        const row = documents.get(id);
        if (row.sensitive) return unavailable(id + ' declares a sensitive input. This host does not accept secret values.');
      }
      for (const row of documents.values()) for (const material of row.document?.materials ?? []) {
        if (material.source?.kind === 'local') controls.materialRoots[material.source.input] = (await sourceFolder(bound, path)).folder;
      }
      const target = { project: bound.project };
      const installedIds = new Set(installed.map(entry => entry.managementId));
      // Only what Core recorded as an authored change is removed or replaced here: a manifest may name any id.
      const foreign = ids => {
        const id = ids.find(id => !installed.some(entry => entry.managementId === id && entry.change));
        return id ? { ...unavailable(id + ' is not installed here as an authored change.'), path, digest: read.digest } : null;
      };
      const program = operation === 'remove' ? undefined : chosen.find(id => documents.get(id).refused);
      if (program) return { status: 'refused', code: 'PROGRAM_REFUSED', reason: program + ' · ' + documents.get(program).refused, path, digest: read.digest };
      const changes = chosen.map(id => { const row = documents.get(id); return { managementId: id, change: row.document, inputs: row.inputs, requires: row.requires }; });
      const groups = read.groups.map(group => ({ id: group.id, members: group.members.filter(id => chosen.includes(id)) })).filter(group => group.members.length);
      let request, result;
      if (operation === 'remove') {
        if (!chosen.length) return unavailable('Choose at least one change to remove.');
        const refused = foreign(chosen);
        if (refused) return refused;
        controls = { logging: 'off' };
        result = await core.prepareRemoval({ target, scope: 'project', removals: chosen.map(managementId => ({ managementId })), ...(resolutions && { resolutions }) }, controls);
      } else {
        request = { schema: 'urn:aihq:core:change-request:0.1.0', mode: 'vibe', scope: 'project', target, changes, ...(groups.length && { groups }),
          ...(resolutions && { resolutions }) };
        if (operation === 'update') {
          if (!Array.isArray(omit) || omit.some(id => !ids.includes(id) || chosen.includes(id))) return unavailable('Leave out only changes this source declares and you did not include.');
          const replaced = [...chosen, ...omit].filter(id => installedIds.has(id));
          if (!replaced.length) return unavailable('None of this source\'s changes is installed here. Review an install instead.');
          const refused = foreign(replaced);
          if (refused) return refused;
          result = await core.prepareUpdate({ target, scope: 'project', updates: [{ managementIds: replaced, request }] }, controls);
        } else result = await core.prepare(request, controls);
      }
      if (interrupted && !changeRecoveryReviewMatches(interrupted.record, inventory, result.review)) return originalUnavailable();
      const prepared = preparedReview(result);
      // A reviewed skip leaves part of the request undone: Core wants that approved explicitly.
      if (prepared.status === 'ready' && resolutions?.some(entry => entry?.choice === 'skip')) prepared.status = 'partial';
      const entries = result.entries?.map(entry => ({ managementId: entry.managementId, disposition: entry.disposition, status: entry.status, reason: entry.reason,
        members: entry.members?.map(member => ({ path: member.path, kind: member.kind, action: member.action, reason: member.reason })) }));
      const account = changeScope(scope, chosen.map(id => documents.get(id)), result.review) === 'user' && ['ready', 'partial'].includes(prepared.status);
      const limit = preparedLimit(prepared, result.review, bound.project) ?? (account ? { ...reviewOnly(), status: 'review-only' } : null);
      if (limit) return { ...prepared, ...limit, ...(entries && { entries }), project: bound.project, operation, path, digest: read.digest };
      if (!['ready', 'partial'].includes(prepared.status) || !result.handle || typeof result.review?.reviewDigest !== 'string') {
        return { ...prepared, ...(entries && { entries }), operation, path, digest: read.digest,
          reason: prepared.reason ?? (entries?.some(entry => entry.disposition === 'retained') ? 'Core kept a change that another installed change still requires.' : 'Core did not prepare an applicable change.') };
      }
      const selection = { kind: 'authored', path, digest: read.digest, include: chosen,
        grouped: Boolean(groups.length || changes.some(entry => entry.requires.length)),
        identities: Object.fromEntries(chosen.map(id => [id, documents.get(id).identity])) };
      return holdReview(result, { prepared: { ...prepared, ...(entries && { entries }), path, digest: read.digest }, session, bound, directory,
        controls, operation, began, request, source: { path, digest: read.digest }, selection, recoveryRecord: interrupted?.record,
        canRecord: scope === 'project' && operation === 'install' && !resolutions?.length });
    } catch (error) {
      return unavailable('Core could not prepare this change: ' + publicMessage(error, 'unexpected error'));
    } finally { lock.busy = false; }
  }

  function holdReview(result, { prepared, session, bound, directory, controls, operation, began,
    request, source, selection, recoveryRecord, canRecord, removedId }) {
    if (!prepared) {
      prepared = preparedReview(result);
      const limit = preparedLimit(prepared, result.review, bound.project);
      if (limit) return { ...prepared, ...limit };
      if (!['ready', 'partial'].includes(prepared.status) || !result.handle || typeof result.review?.reviewDigest !== 'string') return prepared;
    }
    if (began !== generation) return replacedInputs();
    review = { session, review: result.review, id: randomUUID(), project: bound.project, directory, handle: result.handle,
      controls, request, operation, source, selection, recoveryRecord, canRecord, removedId, digest: result.review.reviewDigest, partial: prepared.status === 'partial' };
    return { ...prepared, id: review.id, project: bound.project, operation };
  }

  function recover({ binding, session, managementId, operation, record }) {
    const selected = record?.selection;
    return prepare({ binding, session, ...(operation === 'finish' ? { path: selected.path, expectedDigest: selected.digest, include: selected.include }
      : { operation: 'remove' }) }, { managementId, record });
  }

  function cancel(binding) {
    if (lock.busy || !reviewMatches(review, binding)) return unavailable('Choose a current Core review to cancel.');
    review = undefined;
    return { status: 'cancelled' };
  }

  async function apply({ id, reviewDigest, session, confirmed, allowPartial }) {
    if (lock.busy) return unavailable('A different project operation is in progress.');
    if (confirmed !== true || !reviewMatches(review, { id, reviewDigest, session })) return unavailable('A current Core review and explicit confirmation are required.');
    if (review.partial && allowPartial !== true) return unavailable('Explicitly approve the partial Core review to continue.');
    const selected = review;
    review = undefined;
    lock.busy = true;
    try {
      const [{ api: core }, { api: contracts }] = await load();
      const bound = await bind(core, contracts);
      if (bound.status !== 'ok' || bound.project !== selected.project) return unavailable('The reviewed project folder changed. Prepare again.');
      const directory = await stat(bound.project, { bigint: true });
      if (directory.dev !== selected.directory.dev || directory.ino !== selected.directory.ino) return unavailable('The reviewed project folder was replaced. Prepare again.');
      const now = selected.source && await inspectSource(core, contracts, bound, selected.source.path);
      if (now && now.digest !== selected.source.digest) {
        return { status: 'rejected', code: 'REVIEW_STALE', changed: 'source', reason: 'The source folder changed after this review. Nothing was applied. Read it and prepare again.', diagnostics: [{ code: 'REVIEW_STALE', changed: 'source' }] };
      }
      const limit = applyRefusal(selected.review, selected.project);
      if (limit) return limit;
      const record = selected.recoveryRecord ?? (selected.canRecord && await recoveryRecords?.begin(core, bound.project, directory,
        selected.selection.include, selected.selection).catch(() => undefined));
      if (selected.removedId) await recoveryRecords?.stageRemoval(record, selected.removedId);
      const result = await core.apply(selected.handle, { approved: true, origin: 'interactive', reviewDigest, ...(selected.partial && { allowPartial: true }) }, selected.controls);
      const outcome = reviewOutcome(result);
      if (result.completion === 'incomplete' && !selected.removedId) await recoveryRecords?.noteRun(record, result.runId).catch(() => {});
      if (result.completion === 'rejected' && !selected.recoveryRecord) await recoveryRecords?.end(record).catch(() => {});
      if (result.completion === 'complete') {
        if (selected.removedId) await recoveryRecords?.removed(record, selected.removedId).catch(() => {});
        else await recoveryRecords?.end(record).catch(() => {});
        if (selected.operation !== 'remove') await Promise.resolve(onApplied?.({ managementIds: selected.selection.include,
          path: selected.selection.path, identities: selected.selection.identities })).catch(() => {});
      }
      if (result.completion !== 'complete' || !selected.request || typeof core.checkFiles !== 'function') return outcome;
      const verification = await core.checkFiles(selected.request, {}).catch(() => null);
      return { ...outcome, ...(verification?.fileState && { fileState: verification.fileState }) };
    } catch {
      return unavailable('Core could not complete this change. Check project files before preparing again.');
    } finally { lock.busy = false; }
  }

  // A host that changes its Catalog inputs drops what was reviewed on them, and what is still being prepared.
  function close() {
    generation++;
    review = undefined;
  }

  return { read, prepare, recover, apply, cancel, close };
}
