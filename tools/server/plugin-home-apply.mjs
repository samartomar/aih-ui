import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { projectLock } from './project-lock.mjs';
import { currentClaim } from './project-review.mjs';

export const HOME_APPLY_SETTING = 'AIH_WORKBENCH_HOME_APPLY';
const config = '.codex/config.toml';
const ref = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
const fold = path => process.platform === 'win32' ? path.toLowerCase() : path;
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && fold(a) === fold(b);
const refused = (code, reason) => ({ status: 'unavailable', code, reason });

function identify(path) {
  const named = resolve(path);
  const real = realpathSync.native(named);
  const status = statSync(real, { bigint: true });
  if (!samePath(real, named) || !status.isDirectory()) throw Error('Expected a regular directory');
  const { dev, ino } = status;
  return { path: real, dev, ino };
}

function sameHome(a, b) {
  return samePath(a.path, b.path) && a.dev === b.dev && a.ino === b.ino;
}

/** Read the operator's setting once, before handling requests. */
export function pinPluginHome(setting = process.env[HOME_APPLY_SETTING]) {
  if (setting === undefined) return undefined;
  if (typeof setting !== 'string' || !isAbsolute(setting) || setting.trim() !== setting || setting.includes('\0') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(setting))) {
    return { status: 'off', reason: 'Name the absolute path to the host account’s home to enable Codex skill changes.' };
  }
  try {
    const home = identify(setting);
    if (home.path !== parse(home.path).root && sameHome(home, identify(homedir()))) return { status: 'on', ...home };
  } catch { /* A missing, unreadable or redirected home stays off. */ }
  return { status: 'off', reason: 'The selected home is unavailable or differs from the host account’s home.' };
}

function homeUnchanged(pin) {
  try { return sameHome(pin, identify(pin.path)) && sameHome(pin, identify(homedir())); }
  catch { return false; }
}

function entry(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function safeEntry(path, type) {
  const found = entry(path);
  if (!found) return true;
  return samePath(realpathSync.native(path), path) && !found.isSymbolicLink() &&
    (type !== 'file' && found.isDirectory() || type !== 'folder' && found.isFile() && found.nlink === 1);
}

function safePlaces(pin, core) {
  const home = pin.path, state = core.resolveStateLocation?.();
  const codex = join(home, '.codex'), stateRoot = join(home, '.aih', 'core');
  if (!samePath(state?.root, stateRoot) ||
      (process.env.CODEX_HOME !== undefined && !samePath(process.env.CODEX_HOME, codex)) ||
      !safeEntry(codex, 'folder') || !safeEntry(join(codex, 'config.toml'), 'file') ||
      !safeEntry(join(home, '.aih'), 'folder') || !safeEntry(stateRoot, 'folder')) return false;
  const pending = entry(stateRoot) ? [stateRoot] : [];
  let count = 0;
  while (pending.length) {
    const folder = pending.pop();
    for (const child of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, child.name);
      if (++count > 50_000 || !safeEntry(path)) return false;
      if (child.isDirectory()) pending.push(path);
    }
  }
  return true;
}

function pathProblem(pin, core) {
  if (!homeUnchanged(pin)) return refused('HOME_CHANGED', 'The reviewed home folder changed. Prepare again.');
  try { if (safePlaces(pin, core)) return null; } catch { /* An unreadable path stays review-only. */ }
  return refused('HOME_PATH_UNSAFE', 'The Codex settings or Core records could not be confined to the reviewed home.');
}

/** A user-scope skill change starts with a recorded native plugin and its current project's claim. */
export async function pluginSkillAction(core, { claim, project, client, scope, options, managementId, operation, pin }) {
  if (operation !== 'remove' || scope !== 'user' || client !== 'codex') return null;
  const reverse = Boolean(claim.switchOff) && options.item === undefined && options.removalChoice === undefined;
  if (!reverse && options.removalChoice !== 'switch-off') return null;
  const item = reverse ? claim.switchOff.item : options.item;
  const framework = reverse ? claim.switchOff.framework : managementId;
  if (!ref(framework) || !ref(item)) return null;
  const pluginClaim = reverse ? await currentClaim(core, project, client, framework, scope) : claim;
  if (pluginClaim?.installState !== 'complete' || pluginClaim.scope !== 'user' || pluginClaim.framework !== framework ||
      pluginClaim.claims?.length !== 1 || pluginClaim.claims[0].cli !== client || pluginClaim.claims[0].project !== project) return null;
  const plugins = pluginClaim.plugins?.filter(record => record.cli === client && record.contains?.includes(item) && ref(record.skills?.[item]));
  if (plugins?.length !== 1 || !ref(plugins[0].plugin)) return null;
  const plugin = plugins[0].plugin, name = plugin + ':' + plugins[0].skills[item];
  const action = { direction: reverse ? 'on' : 'off', framework, item, plugin, name, managementId, project,
    data: pluginClaim.data, commit: plugins[0].commit };
  if (!reverse) return action;
  const member = claim.members?.[0];
  return claim.switchOff.cli === client && claim.switchOff.name === name && claim.scope === 'user' &&
    claim.installState === 'complete' && claim.members?.length === 1 && member.kind === 'text-block' &&
    member.blockId === item && member.state === 'matching' && samePath(member.path, join(pin.path, '.codex', 'config.toml')) ? action : null;
}

const stepKeys = ['step', 'op', 'managementId', 'sentence', 'cantPromise', 'effect', 'path'];
const switchKeys = [...stepKeys, 'framework', 'item', 'cli', 'clis', 'plugin', 'root', 'format', 'key', 'entry'];
const reviewKeys = new Set(['schema', 'request', 'scope', 'target', 'steps', 'conflicts', 'failureRule', 'warnings', 'reviewDigest']);

function hasAdmission(review, action) {
  const policy = review?.organization, admitted = policy?.pluginSkill;
  return policy?.admitted === true && Array.isArray(policy.denials) && policy.denials.length === 0 &&
    policy.target?.scope === 'user' && policy.target.client?.id === 'codex' && policy.target.client.surface === 'cli' &&
    admitted?.direction === action.direction && admitted.framework === action.framework && admitted.item === action.item;
}

function knownReview(review, pin, action, contracts, enterprise) {
  const step = review?.steps?.[0];
  if (review?.schema !== 'urn:aihq:core:review:0.1.0' || review.request !== 'removal' || review.scope !== 'user' ||
      !Object.keys(review).every(key => reviewKeys.has(key) || enterprise && key === 'organization') ||
      !review.target || Object.keys(review.target).length !== 1 ||
      (action.direction === 'off' ? review.target.project !== null : !samePath(review.target.project, action.project)) ||
      !Array.isArray(review.steps) || review.steps.length !== 1 || !step || step.step !== 0 ||
      !Array.isArray(review.conflicts) || review.conflicts.length !== 0 ||
      typeof review.failureRule !== 'string' || !Array.isArray(review.warnings) || review.warnings.some(warning => typeof warning !== 'string') ||
      !/^[a-f0-9]{64}$/.test(review.reviewDigest ?? '') || contracts.validateFormat?.(review).status !== 'ok' ||
      enterprise && !hasAdmission(review, action)) return false;
  if (action.direction === 'on') return Object.keys(step).every(key => stepKeys.includes(key)) &&
    step.op === 'remove' && ['replace-file', 'remove-file'].includes(step.effect) && step.managementId === action.managementId &&
    samePath(step.path, join(pin.path, '.codex', 'config.toml'));
  const block = '[[skills.config]]\nname = "' + action.name + '"\nenabled = false\n';
  return Object.keys(step).every(key => switchKeys.includes(key)) && step.op === 'switch-off' &&
    ['create-file', 'replace-file', 'already-satisfied'].includes(step.effect) && step.root === 'user' && step.path === config &&
    step.framework === action.framework && step.item === action.item && step.plugin === action.plugin &&
    step.cli === 'codex' && step.clis?.length === 1 && step.clis[0] === 'codex' && step.format === 'toml' && step.key === action.item &&
    (step.entry === block || step.entry === block.replaceAll('\n', '\r\n'));
}

/** The host holds exactly one reviewed Codex config change at a time. */
export function pluginHomeApply(pin, { enterprise = false } = {}) {
  return {
    open: async (core, action, allowed) => {
      if (pin?.status !== 'on' || !action || await allowed?.() !== true) return null;
      const problem = pathProblem(pin, core);
      if (problem) return { problem };
      const lock = projectLock(pin.path);
      if (lock.busy) return { problem: refused('HOME_BUSY', 'A change to this home is already in progress.') };
      lock.busy = true;
      return { path: pin.path, direction: action.direction, name: action.name, action, lock };
    },
    hasAdmission: (review, home) => hasAdmission(review, home.action),
    accepts: (prepared, home, contracts) => home && prepared.status === 'ready' && knownReview(prepared.review, pin, home.action, contracts, enterprise),
    async issue(review) {
      if (await pin.codes?.issue({ id: review.id, digest: review.digest }) === true) return null;
      return refused('HOME_CODE_UNAVAILABLE', 'The host could not write the code for this review.');
    },
    async confirm(review, { home, confirmed, code }, allowed) {
      if (!review.home) return refused('HOME_CONFIRMATION_REFUSED', 'Choose a review for this home folder.');
      review.homeConfirmation = undefined;
      if (confirmed !== true || home !== review.home.path || await allowed?.() !== true) {
        return refused('HOME_CONFIRMATION_REFUSED', 'Confirm the exact home shown in this review.');
      }
      if (!homeUnchanged(pin)) return refused('HOME_CHANGED', 'The reviewed home folder changed. Prepare again.');
      const accepted = await pin.codes?.use(code, { id: review.id, digest: review.digest });
      if (accepted === 'limit') return refused('HOME_CODE_LIMIT', 'Too many wrong codes. Try again in fifteen minutes.');
      if (accepted !== true) return refused('HOME_CODE_REQUIRED', 'Enter the code this host wrote for this review.');
      review.homeConfirmation = randomUUID();
      return { status: 'confirmed', homeConfirmation: review.homeConfirmation, reviewDigest: review.digest, home };
    },
    unconfirmed(review, id) {
      return review.home && (!review.homeConfirmation || review.homeConfirmation !== id) ?
        refused('HOME_CONFIRMATION_REQUIRED', 'Confirm this home folder change separately before applying it.') : null;
    },
    async refusal(core, contracts, selected, allowed) {
      if (await allowed?.() !== true || !knownReview(selected.review, pin, selected.home.action, contracts, enterprise)) {
        return refused('HOME_REVIEW_REFUSED', 'The selected Codex skill change is no longer eligible for Apply.');
      }
      const before = pathProblem(pin, core);
      if (before) return before;
      const action = selected.home.action;
      const client = 'codex', { project } = selected, scope = 'user', { managementId } = action;
      const claim = await currentClaim(core, project, client, managementId, scope);
      const options = action.direction === 'off' ? { item: action.item, removalChoice: 'switch-off' } : {};
      const current = claim && await pluginSkillAction(core, { claim, project, client, scope, options, managementId, operation: 'remove', pin });
      if (!current || JSON.stringify(current) !== JSON.stringify(action)) {
        return refused('HOME_REVIEW_REFUSED', 'The recorded Codex skill changed. Prepare again.');
      }
      return pathProblem(pin, core);
    },
  };
}
