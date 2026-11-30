// What this host may hold for Apply: known file changes inside the reviewed project folder, and nothing else. Every path
// that holds or applies a Core review asks here at Prepare, and again about the held review immediately before Apply.
// The lists name what is allowed. An operation, effect, scope or field they do not know stays review-only.
import { isAbsolute, relative, sep } from 'node:path';
import { reviewOnly } from './project-request.mjs';

const REQUESTS = new Set(['plan', 'change', 'update', 'removal']);
const FILE_OPERATIONS = new Set(['write', 'merge', 'link', 'fetch', 'remove',
  'file.write', 'file.remove', 'config.entries', 'config.member', 'text.block', 'hook.group']);
const FILE_EFFECTS = new Set(['create-file', 'replace-file', 'remove-file', 'already-satisfied', 'conflict', 'skipped', 'unchanged']);
const PROGRAM_OPERATIONS = new Set(['plugin', 'tool-command', 'upstream-installer', 'upstream-setup', 'process.run']);
const PROGRAM_EFFECTS = new Set(['run-program', 'opaque-process']);
// Everything Core's review format says about a file step. A field this list does not know may carry an effect.
const STEP_FIELDS = new Set(['step', 'op', 'managementId', 'sentence', 'cantPromise', 'update', 'effect', 'root', 'path', 'item', 'items',
  'clis', 'displaces', 'to', 'linkType', 'requires', 'details', 'framework', 'cli', 'route', 'format', 'key', 'entry', 'inputs', 'contains',
  'executableConfiguration', 'checks']);
const FILE_CHECKS = new Set(['file.sha256']);

const inside = (folder, path) => {
  const rest = relative(folder, path);
  return rest !== '' && rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
};
// A relative path that names something below its root: no drive, no alternate data stream, no climbing and no empty name.
const plainPath = path => !/[:\0]/.test(path) && !/^[\\/]/.test(path) && /[^.\\/\s]/.test(path) && !path.split(/[\\/]/).some(name => /^\.\.[. ]*$/.test(name));
const checksOf = value => value === undefined ? [] : Array.isArray(value) ? value : [null];
const fileCheck = check => FILE_CHECKS.has(check?.kind);

// `file` is a known file change in the project, `program` starts a program, `user` reaches another folder.
function stepReach(step, project) {
  if (step === null || typeof step !== 'object') return 'unknown';
  const details = step.details ?? {};
  if (PROGRAM_OPERATIONS.has(step.op) || PROGRAM_EFFECTS.has(step.effect) || step.commands !== undefined || step.program !== undefined ||
    step.presenceCheck !== undefined || details.executable !== undefined || details.argv !== undefined) return 'program';
  if (![step.checks, details.checks].every(value => checksOf(value).every(fileCheck))) return 'program';
  if (!FILE_OPERATIONS.has(step.op) || !FILE_EFFECTS.has(step.effect) || Object.keys(step).some(name => !STEP_FIELDS.has(name))) return 'unknown';
  // Core gives a removal step its exact path and no root.
  if (step.root !== 'project' && !(step.root === undefined && step.op === 'remove')) return 'user';
  if (step.path === undefined) return step.effect === 'skipped' && step.root === 'project' ? 'file' : 'unknown';
  if (typeof step.path !== 'string') return 'unknown';
  if (isAbsolute(step.path) && !inside(project, step.path)) return 'user';
  // Only a removal names an exact absolute path. Every other step names a place relative to the project root.
  if (step.root === undefined) return isAbsolute(step.path) && plainPath(relative(project, step.path)) ? 'file' : 'unknown';
  return plainPath(step.path) ? 'file' : 'unknown';
}

const { code: userCode, reason: userReason } = reviewOnly();
const REASONS = {
  program: { code: 'PROGRAM_REVIEW_ONLY', reason: 'Review only. These commands run the client itself or another program and can change files outside this project. Run them yourself after reviewing them.' },
  user: { code: userCode, reason: userReason },
  unknown: { code: 'REVIEW_ONLY', reason: 'Review only. This host applies known file changes inside the project folder only. Nothing was written.' },
};

const REFUSALS = new Set(['blocked', 'refused', 'invalid', 'rejected', 'cancelled', 'unavailable', 'unsupported-version']);

/** Why this Core review cannot be applied here, or null when every part of it is a known file change inside `project`. */
export function applyLimit(review, project) {
  const limit = kind => ({ kind, ...REASONS[kind] });
  if (review === null || typeof review !== 'object' || !Array.isArray(review.steps) || !review.steps.length) return limit('unknown');
  const reaches = review.steps.map(step => stepReach(step, project));
  if (!checksOf(review.checks).every(fileCheck)) reaches.push('program');
  if (review.scope !== 'project') reaches.push(review.scope === 'user' ? 'user' : 'unknown');
  if (!REQUESTS.has(review.request) || review.environment !== undefined) reaches.push('unknown');
  const worst = ['program', 'user', 'unknown'].find(kind => reaches.includes(kind));
  return worst ? limit(worst) : null;
}

/** The limit of a prepared review: work that runs a program is named as soon as Core shows it, anything else once it could be applied,
 *  and what Core itself denied or refused keeps Core's answer.
 *  A request that names a program stays a program, whatever its review shows. */
export function preparedLimit(prepared, review, project, program = false) {
  // Core's own denial or refusal stays Core's: it holds no handle here, and "run it yourself" would contradict it.
  if (!['ready', 'partial'].includes(prepared.status) && (prepared.code === 'AUTHORITY_DENIED' || REFUSALS.has(prepared.status))) return null;
  const limit = !review && !['ready', 'partial'].includes(prepared.status) ? null
    : program ? { kind: 'program', ...REASONS.program } : applyLimit(review, project);
  return limit && (limit.kind === 'program' || ['ready', 'partial'].includes(prepared.status))
    ? { status: 'review-only', code: limit.code, reason: limit.reason } : null;
}

/** The refusal for a held review that may not be applied, or null. */
export function applyRefusal(review, project) {
  const limit = applyLimit(review, project);
  return limit && { status: 'unavailable', code: limit.code, reason: limit.reason };
}

const readOnly = why => why + ' This host reads such a change but does not prepare or apply it.';

/** Why a change document is not prepared here, or null: it starts a program, its checks do, or it is not a known file change. */
export function changeProgram(document) {
  const { operations, checks } = document ?? {};
  if (!Array.isArray(operations)) return readOnly('This change document is incomplete.');
  if (operations.some(operation => operation?.kind === 'process.run')) return readOnly('This change runs a program.');
  // An operation names its checks by id. The checks themselves are declared once for the document.
  if (checksOf(checks).some(check => !fileCheck(check))) return readOnly('This change checks its result by running a program.');
  return operations.every(operation => FILE_OPERATIONS.has(operation?.kind)) ? null : readOnly('This change uses an unknown operation.');
}

/** Under an organization policy, own content needs its kind listed, and its framework wherever the policy lists frameworks. */
export function ownContentDenials(organization, { plan, contents }) {
  const { own, frameworks } = organization?.sources ?? {};
  const kinds = Array.isArray(own?.kinds) ? own.kinds : [];
  const planned = [...new Set((plan?.plan ?? []).flatMap(step => [step.item, ...(step.items ?? []), ...(step.contains ?? [])]).filter(Boolean))];
  const deny = (path, message) => ({ code: 'AUTHORITY_DENIED', path, message });
  if (!planned.length) return [deny('', 'The plan names no item the organization policy can permit.')];
  return planned.flatMap(id => {
    const content = contents.find(entry => entry.items?.some(item => item.id === id));
    const item = content?.items.find(entry => entry.id === id);
    if (!item || !kinds.includes(item.kind)) return [deny(id, 'The organization policy does not list own content of kind ' + (item?.kind ?? 'unknown') + '.')];
    if (frameworks !== undefined && !(Array.isArray(frameworks) && frameworks.includes(content.framework?.id))) {
      return [deny(id, 'The organization policy does not list the framework ' + (content.framework?.id ?? 'unknown') + '.')];
    }
    return [];
  });
}
