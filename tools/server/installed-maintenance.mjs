// Installed-state maintenance for one host's project: where each installed change came from, whether its source now
// offers something else, and the choices a person made about that (accepted, deferred, dismissed, or tried). Every fact
// is read here from Core's inventory, the host's prepared Catalog pin, or the change source folder; the browser only names
// which finding it is answering. Choices are kept with the version and provenance they answered, so a later source
// revision starts a new question instead of inheriting an old answer.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { projectInventory } from './project-review.mjs';

const FORMAT = 'aih-workbench-installed-state/1';
const DECISIONS = ['accepted', 'deferred', 'dismissed'];
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const queues = new Map([['', Promise.resolve()]]);
const unreadable = () => Object.assign(new Error('The choices this host keeps could not be read. They were left as they are.'), { code: 'STORE_UNREADABLE' });
const unavailable = reason => ({ status: 'unavailable', reason });
const text = (value, limit) => typeof value === 'string' && value.length <= limit;

export function createInstalledStore(directory) {
  const file = directory && join(directory, 'installed-state.json');
  // Every Catalog set of this host keeps its own store object over one file, so the file holds the queue.
  if (file && !queues.has(file)) queues.set(file, Promise.resolve());
  // Only a file that was never written is empty. One that cannot be read keeps its records, and nothing is written over it.
  async function read() {
    if (!file) return { format: FORMAT, projects: {} };
    let value;
    try { value = JSON.parse(await readFile(file, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return { format: FORMAT, projects: {} };
      throw unreadable();
    }
    if (value?.format !== FORMAT || value.projects === null || typeof value.projects !== 'object' || Array.isArray(value.projects)) throw unreadable();
    return value;
  }
  const empty = () => ({ sources: {}, decisions: [], trials: [], recoveries: {} });
  return {
    persistent: Boolean(file),
    async project(project) { return { ...empty(), ...(await read()).projects[sha(project)] }; },
    // Serialised read-modify-write so concurrent requests cannot drop each other's records.
    update(project, change) {
      const run = queues.get(file ?? '').then(async () => {
        if (!file) throw new Error('This host has no state folder.');
        const all = await read();
        const key = sha(project);
        const current = { ...empty(), ...all.projects[key] };
        const next = change(structuredClone(current)) ?? current;
        all.projects[key] = { ...next, project };
        await mkdir(dirname(file), { recursive: true });
        const temporary = file + '.' + randomUUID() + '.tmp';
        await writeFile(temporary, JSON.stringify(all, null, 1), { mode: 0o600 });
        await rename(temporary, file).catch(async error => { await rm(temporary, { force: true }); throw error; });
        return next;
      });
      queues.set(file ?? '', run.catch(() => {}));
      return run;
    },
  };
}

const counts = members => {
  const total = { matching: 0, changed: 0, missing: 0, unchecked: 0, displaced: 0, generated: 0 };
  for (const member of members) {
    const key = { matching: 'matching', 'changed-by-you': 'changed', missing: 'missing', unchecked: 'unchecked', 'displaced-by': 'displaced', generated: 'generated' }[member.state];
    if (key) total[key]++;
  }
  return total;
};

export function createInstalledMaintenance({ consumer, project, catalog, store, changes, recoveryRecords, managed }) {
  let modules;
  const load = () => modules ??= Promise.all([loadPublic(consumer, '@aihq/core', '.'), loadPublic(consumer, '@aihq/core', './contracts')]);

  // Where an installed entry would be updated from, and what that source offers now.
  async function updateSource(entry, registered, catalogData, sourceReads) {
    if (entry.data?.commit) {
      const base = { kind: 'catalog', repository: entry.data.repository, installedVersion: entry.data.commit };
      if (!catalogData) return { ...base, state: 'unknown', reason: 'This host has no prepared Catalog to compare with.' };
      if (catalogData.repository !== entry.data.repository) return { ...base, state: 'stale', reason: 'This install came from a different Catalog repository than the one this host reads now.', offeredVersion: catalogData.commit, offeredRepository: catalogData.repository };
      return catalogData.commit === entry.data.commit
        ? { ...base, state: 'current', offeredVersion: catalogData.commit }
        : { ...base, state: 'available', offeredVersion: catalogData.commit };
    }
    const source = registered?.[entry.managementId];
    if (entry.change?.identity && source) {
      const base = { kind: 'authored', path: source.path, installedVersion: entry.change.identity };
      const read = await sourceReads(source.path);
      if (read?.missing) return { ...base, state: 'stale', reason: 'The change source folder no longer exists, so there is nothing to compare with.' };
      // A source that could not be read says nothing about what it declares.
      if (read?.status !== 'no-declaration' && !read?.changes) return { ...base, state: 'unknown', reason: 'The change source folder could not be read now' + (read?.reason ? ': ' + read.reason : '.') };
      const row = read.changes?.find(change => change.managementId === entry.managementId);
      if (!row?.identity) return { ...base, state: 'stale', reason: 'The change source folder no longer declares this change, so there is nothing to compare with.' };
      return row.identity === entry.change.identity
        ? { ...base, state: 'current', offeredVersion: row.identity, sourceDigest: read.digest }
        : { ...base, state: 'available', offeredVersion: row.identity, sourceDigest: read.digest };
    }
    return { kind: 'unknown', state: 'unknown', reason: entry.change ? 'This change was installed from a source this host did not record.' : 'Core recorded no source that can be checked for updates.',
      ...(entry.change?.identity && { installedVersion: entry.change.identity }) };
  }

  const suggestionsFor = (entry, update) => {
    const found = [];
    const stateCount = counts(entry.members);
    const make = (kind, why, facts) => ({ id: kind + '-' + sha({ kind, managementId: entry.managementId, facts }).slice(0, 16), kind, managementId: entry.managementId,
      scope: { level: 'project', managementId: entry.managementId, members: entry.members.length }, why, facts });
    if (entry.installState === 'interrupted') found.push(make('recover-interrupted', 'Core records this install as interrupted, so its effects are uncertain.',
      { installState: 'interrupted', lastRun: entry.lastRun ?? null, members: stateCount }));
    else if (stateCount.missing > 0) found.push(make('restore-missing', stateCount.missing + ' of ' + entry.members.length + ' recorded files are missing from the project.', { members: stateCount }));
    if (update.state === 'available') found.push(make('update-available', 'The source now offers a different version than the one installed.',
      { installed: update.installedVersion, offered: update.offeredVersion }));
    return found;
  };

  async function overview({ binding }) {
    if (binding !== project) return unavailable('Confirm the project folder configured on the host.');
    try {
      const [{ api: core }, { api: contracts }] = await load();
      const bound = await checkProjectFolder(project, { coreState: { resolveStateLocation: core.resolveStateLocation, stateLocation: contracts.stateLocation } });
      if (bound.status !== 'ok') return unavailable(bound.reason);
      const readInventory = await projectInventory(core, bound.project, 'project');
      const inventory = recoveryRecords ? await recoveryRecords.describe(readInventory, managed ? 'enterprise' : 'vibe') : readInventory;
      if (inventory.status !== 'ready') return inventory;
      const state = await store.project(project);
      const planner = await catalog?.().catch(() => null);
      const catalogData = planner?.verified !== false && planner?.catalog?.data ? { repository: planner.catalog.data.repository, commit: planner.catalog.data.commit } : null;
      const reads = new Map();
      const sourceReads = async path => { if (!reads.has(path)) reads.set(path, changes ? changes.read({ path, binding: project }) : null); return reads.get(path); };
      const installed = [], suggestions = [];
      for (const entry of inventory.entries) {
        const update = await updateSource(entry, state.sources, catalogData, sourceReads);
        const found = suggestionsFor(entry, update);
        const decision = state.decisions.find(record => record.kind === 'update' && record.managementId === entry.managementId &&
          record.installedVersion === update.installedVersion && record.offeredVersion === update.offeredVersion) ?? null;
        installed.push({ managementId: entry.managementId, installState: entry.installState, ...(entry.change && { authored: true }),
          ...(entry.recovery && { recovery: entry.recovery }), lastRun: entry.lastRun ?? null, update, decision,
          members: counts(entry.members), claims: entry.claims ?? [] });
        for (const suggestion of found) suggestions.push({ ...suggestion,
          decision: state.decisions.find(record => record.kind === 'suggestion' && record.suggestionId === suggestion.id) ?? null,
          trial: state.trials.find(record => record.suggestionId === suggestion.id) ?? null });
      }
      return { status: 'ready', project: bound.project, observation: inventory.observation, durable: store.persistent, installed, suggestions,
        decisions: state.decisions, trials: state.trials, catalog: catalogData };
    } catch (error) {
      if (error.code === 'STORE_UNREADABLE') return { ...unavailable(error.message), code: error.code };
      return unavailable('Installed state could not be read.');
    }
  }

  async function decide({ binding, kind, managementId, suggestionId, decision, reason }) {
    if (!['update', 'suggestion'].includes(kind) || !DECISIONS.includes(decision) || !text(managementId, 128) || (reason != null && !text(reason, 600))) return unavailable('Choose an update or suggestion and accepted, deferred or dismissed.');
    const current = await overview({ binding });
    if (current.status !== 'ready') return current;
    if (!store.persistent) return unavailable('This host has no state folder, so a choice cannot be kept.');
    const row = current.installed.find(entry => entry.managementId === managementId);
    if (!row) return unavailable('This change is no longer installed.');
    let subject;
    if (kind === 'update') {
      if (row.update.state !== 'available') return unavailable('No update is offered for this change.');
      subject = { installedVersion: row.update.installedVersion, offeredVersion: row.update.offeredVersion,
        provenance: { kind: row.update.kind, ...(row.update.repository && { repository: row.update.repository }), ...(row.update.path && { path: row.update.path }),
          ...(row.update.sourceDigest && { sourceDigest: row.update.sourceDigest }) } };
    } else {
      const suggestion = current.suggestions.find(entry => entry.id === suggestionId && entry.managementId === managementId);
      if (!suggestion) return unavailable('This suggestion no longer applies.');
      subject = { suggestionId, suggestionKind: suggestion.kind, why: suggestion.why, facts: suggestion.facts };
    }
    const record = { id: 'decision-' + randomUUID().slice(0, 8), kind, managementId, scope: 'project', decision, ...(reason && { reason }), ...subject, recordedAt: new Date().toISOString() };
    await store.update(project, state => {
      state.decisions = state.decisions.filter(entry => !(entry.kind === record.kind && entry.managementId === managementId &&
        (kind === 'update' ? entry.installedVersion === record.installedVersion && entry.offeredVersion === record.offeredVersion : entry.suggestionId === record.suggestionId)));
      state.decisions.push(record);
      return state;
    });
    return { status: 'recorded', record };
  }

  async function trial({ binding, suggestionId }) {
    const current = await overview({ binding });
    if (current.status !== 'ready') return current;
    if (!store.persistent) return unavailable('This host has no state folder, so a trial cannot be kept.');
    const suggestion = current.suggestions.find(entry => entry.id === suggestionId);
    if (!suggestion) return unavailable('This suggestion no longer applies.');
    const row = current.installed.find(entry => entry.managementId === suggestion.managementId);
    const record = { id: 'trial-' + randomUUID().slice(0, 8), suggestionId, suggestionKind: suggestion.kind, managementId: suggestion.managementId,
      scope: 'project', startedAt: new Date().toISOString(), baseline: { installState: row.installState, members: row.members, installedVersion: row.update.installedVersion ?? null }, status: 'open' };
    await store.update(project, state => { state.trials = state.trials.filter(entry => entry.suggestionId !== suggestionId); state.trials.push(record); return state; });
    return { status: 'recorded', record };
  }

  // What changed since a recorded choice or trial, read fresh: it never reports an outcome Core does not show now.
  async function revisit({ binding, id }) {
    const current = await overview({ binding });
    if (current.status !== 'ready') return current;
    const trialRecord = current.trials.find(entry => entry.id === id);
    const decisionRecord = current.decisions.find(entry => entry.id === id);
    const record = trialRecord ?? decisionRecord;
    if (!record) return unavailable('No recorded choice has that ID.');
    const row = current.installed.find(entry => entry.managementId === record.managementId);
    const now = row ? { installState: row.installState, members: row.members, installedVersion: row.update.installedVersion ?? null, update: row.update.state } : null;
    const before = trialRecord ? trialRecord.baseline : { installedVersion: record.installedVersion ?? null, members: null, installState: null };
    const outcome = !now ? 'The change is no longer installed.'
      : before.installedVersion && now.installedVersion && before.installedVersion !== now.installedVersion ? 'The installed version changed since this was recorded.'
      : before.members && JSON.stringify(before.members) !== JSON.stringify(now.members) ? 'Member states changed since this was recorded.'
      : 'Core shows no change since this was recorded.';
    const revisitedAt = new Date().toISOString();
    if (trialRecord && store.persistent) await store.update(project, state => { const found = state.trials.find(entry => entry.id === id); if (found) { found.lastRevisitedAt = revisitedAt; found.lastOutcome = outcome; } return state; });
    return { status: 'ok', id, recorded: record, now, outcome, revisitedAt };
  }

  async function clear({ binding, id }) {
    const current = await overview({ binding });
    if (current.status !== 'ready') return current;
    if (!store.persistent) return unavailable('This host has no state folder.');
    await store.update(project, state => { state.decisions = state.decisions.filter(entry => entry.id !== id); state.trials = state.trials.filter(entry => entry.id !== id); return state; });
    return { status: 'cleared', id };
  }

  async function remember({ managementIds, path, identities }) {
    if (!store.persistent) return;
    await store.update(project, state => { for (const id of managementIds) state.sources[id] = { path, identity: identities?.[id] ?? null, recordedAt: new Date().toISOString() }; return state; });
  }

  return { overview, decide, trial, revisit, clear, remember };
}
