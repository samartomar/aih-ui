import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { applyLimit, applyRefusal } from './apply-guard.mjs';
import { replacedInputs } from './project-lock.mjs';
import { requestScope } from './project-request.mjs';

const unavailable = reason => ({ status: 'unavailable', reason });
const maxTargets = 16;
const inside = path => path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));

// Every target is a folder inside the project folder the host was started with. Each one keeps its own Core review.
export function createProjectBatch({ project, managed, item, createApi }) {
  let active, working = false, generation = 0;

  async function folder(path) {
    if (typeof path !== 'string' || !path.trim() || path.length > 1024 || path.includes('\0') || !isAbsolute(project ?? '')) return null;
    try {
      const root = await realpath(project), target = await realpath(resolve(root, path));
      return inside(relative(root, target)) && (await stat(target)).isDirectory()
        ? { path: target, label: relative(root, target).split(sep).join('/') || '.' } : null;
    } catch { return null; }
  }

  async function discard() {
    const previous = active;
    active = undefined;
    for (const target of previous?.targets ?? []) await target.api.close?.();
  }

  function overlaps(targets, scope, client) {
    const conflicts = [];
    for (const [index, target] of targets.entries()) for (const other of targets.slice(index + 1)) {
      if (target.path === other.path) conflicts.push({ code: 'duplicate-target', targets: [target.label, other.label],
        blocking: true, reason: 'The same folder was chosen more than once.' });
      else if (inside(relative(target.path, other.path)) || inside(relative(other.path, target.path))) conflicts.push({
        code: 'nested-target', targets: [target.label, other.label], blocking: true,
        reason: 'One chosen folder contains the other. Choose folders with separate project settings.' });
      else if (scope === 'user') conflicts.push({ code: 'shared-user-place', targets: [target.label, other.label], blocking: false, client,
        reason: 'Both projects use the same user-level files. The second project adds its own claim to them.' });
    }
    return conflicts;
  }

  async function prepare({ targets, items, client, scope = 'project', inputs, privateInputs, source, session }) {
    if (working) return unavailable('A batch operation is in progress.');
    if (scope !== requestScope(scope) || !Array.isArray(targets) || targets.length < 2 || targets.length > maxTargets ||
      !Array.isArray(items) || !items.length || items.length > 64 || new Set(items).size !== items.length) {
      return unavailable('Choose between two and ' + maxTargets + ' project folders and the exact items for them.');
    }
    const selection = items.map(item);
    if (selection.some(entry => !entry)) return unavailable('Choose exact items from the current Catalog.');
    const folders = await Promise.all(targets.map(folder));
    if (folders.some(entry => !entry)) return unavailable('Choose existing folders inside the configured project folder.');
    const conflicts = overlaps(folders, scope, client);
    working = true;
    const began = generation;
    try {
      await discard();
      if (conflicts.some(conflict => conflict.blocking)) return { status: 'blocked', conflicts, targets: folders.map(({ path, label }) => ({ path, label, status: 'not-prepared' })) };
      const prepared = [];
      for (const entry of folders) {
        const api = createApi(entry.path);
        const result = await api.prepare({ items: selection, files: [], organizationFiles: false, client, binding: entry.path,
          scope, inputs, privateInputs, source, session });
        if (result.id && applyLimit(result.review, entry.path)) delete result.id;
        prepared.push({ ...entry, api, result });
        for (const conflict of result.review?.conflicts ?? []) conflicts.push({ code: 'existing-content', targets: [entry.label], blocking: false,
          reason: [conflict.target, conflict.key, conflict.reason].filter(Boolean).join(' · ') });
      }
      if (began !== generation) {
        for (const { api } of prepared) await api.close?.();
        return replacedInputs();
      }
      active = { id: randomUUID(), session, targets: prepared };
      return { status: prepared.some(entry => entry.result.id) ? 'ready' : 'blocked', id: active.id, mode: managed ? 'enterprise' : 'vibe', scope, client,
        conflicts, targets: prepared.map(({ path, label, result }) => ({ path, label, ...result })) };
    } finally { working = false; }
  }

  const matches = ({ id, session }) => active && active.id === id && active.session === session;

  // A refused or failed target leaves the others to their own outcome unless the person chose to stop there.
  async function apply({ id, approved, confirmed, continuation = 'stop', inputs, privateInputs, session }) {
    if (working) return unavailable('A batch operation is in progress.');
    if (confirmed !== true || !matches({ id, session }) || !Array.isArray(approved) || !['stop', 'independent'].includes(continuation)) {
      return unavailable('A current batch review and explicit confirmation are required.');
    }
    const batch = active;
    const digests = new Map(approved.map(entry => [entry?.path, entry]));
    if (digests.size !== approved.length || [...digests.keys()].some(path => !batch.targets.some(target => target.path === path))) {
      return unavailable('Approve only the targets shown in this batch review.');
    }
    active = undefined;
    working = true;
    const outcomes = [];
    let halted = false;
    try {
      for (const { path, label, api, result } of batch.targets) {
        const approval = digests.get(path);
        if (!approval || !result.id) { outcomes.push({ path, label, status: 'not-approved', reason: result.id ? undefined : result.reason }); continue; }
        if (halted) { outcomes.push({ path, label, status: 'not-attempted', reason: 'An earlier target did not complete.' }); continue; }
        const outcome = applyRefusal(result.review, path) ?? await api.apply({ id: result.id, reviewDigest: approval.reviewDigest, confirmed: true, allowPartial: approval.allowPartial,
          inputs, privateInputs, session });
        outcomes.push({ path, label, ...outcome });
        halted = outcome.status !== 'applied' && continuation === 'stop';
      }
      const applied = outcomes.filter(outcome => outcome.status === 'applied').length;
      return { status: applied === outcomes.length ? 'applied' : applied ? 'partial' : 'not-applied', applied, outcomes };
    } finally {
      for (const { api } of batch.targets) await api.close?.();
      working = false;
    }
  }

  async function cancel(binding) {
    if (working || !matches(binding)) return unavailable('Choose a current batch review to cancel.');
    await discard();
    return { status: 'cancelled' };
  }

  // A host that changes its Catalog inputs drops what was reviewed on them, and what is still being prepared.
  function close() {
    generation++;
    return discard();
  }

  return { prepare, apply, cancel, close };
}
