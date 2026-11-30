import { homedir } from 'node:os';

// Browser-supplied parts of a project request. The hosts build every Core request from these checked values.
const text = (value, limit) => typeof value === 'string' && Buffer.byteLength(value) <= limit;
const decode = (value, limit) => {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(limit / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(value, 'base64')); }
  catch { return null; }
};
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export const requestScope = value => value === 'user' ? 'user' : 'project';

export const reviewOnly = () => ({ status: 'unavailable', code: 'USER_SCOPE_REVIEW_ONLY',
  reason: 'This host reviews user-scope changes and applies project changes only. Nothing was written.' });

export function checkedRecipe(value) {
  if (!plain(value)) return null;
  const plugin = decode(value.plugin, 64 * 1024), recipe = decode(value.recipe, 384 * 1024);
  const { source } = value, choices = value.choices ?? {};
  if (plugin === null || recipe === null || !text(source?.repository, 2048) || !/^[a-f0-9]{40}$/.test(source.commit ?? '')) return null;
  let url;
  try { url = new URL(source.repository); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  if (!plain(choices) || Object.keys(choices).length > 64 || Object.values(choices).some(ids => !Array.isArray(ids) ||
    ids.length > 256 || ids.some(id => !text(id, 300)))) return null;
  return { plugin, recipe, source: { repository: source.repository, commit: source.commit }, choices, proof: value.proof === true };
}

export function catalogSelection(source, { items, client, scope, recipe }) {
  return recipe ? source.prepareRecipe(recipe, client, scope) : source.prepareSelection(items, client, undefined, [], scope);
}

// Catalog's renderer supplies its own authored content and refuses it from a caller, while Core needs it in the request.
export const catalogControls = (reader, version) => ({ version, readRecipe: reader.readRecipe, planRecipe: reader.planRecipe,
  renderStep: (step, contents, profiles, files) =>
    reader.renderStep(step, contents.filter(content => content.framework?.id !== 'aih'), profiles, files) });

const sorted = value => JSON.stringify(Object.entries(value ?? {}).map(([id, entry]) =>
  [id, Object.entries(entry ?? {}).sort(([a], [b]) => a < b ? -1 : 1)]).sort(([a], [b]) => a < b ? -1 : 1));

// Ordinary values are part of the reviewed request. Core compares private values itself at Apply.
export function ordinaryInputsChanged(request, inputs) {
  return inputs !== undefined && request !== undefined && sorted(request.inputs) !== sorted(inputs);
}

export const staleInputs = () => ({ status: 'rejected', code: 'REVIEW_STALE', changed: 'input',
  reason: 'A setting changed after this review. Prepare the changes again.',
  diagnostics: [{ code: 'REVIEW_STALE', changed: 'input' }] });

// Where a prepared request writes, and who already holds the same user-level content.
export async function affectedScope(core, { scope, project, review }) {
  if (scope !== 'user') return { scope, root: project, reach: 'This project only' };
  const ids = new Set((review?.steps ?? []).map(step => step.managementId));
  const listed = await core.list({ target: { project }, scope: 'user' }).catch(() => null);
  const claims = listed?.status === 'ok' ? listed.entries.filter(entry => ids.has(entry.managementId)).flatMap(entry =>
    (entry.claims ?? []).map(({ cli, project }) => ({ managementId: entry.managementId, cli, project }))) : [];
  return { scope, root: homedir(), reach: 'Every project this account opens with the same CLI', claimedFor: project,
    existingClaims: claims, inventory: listed?.status === 'ok' ? listed.observation : 'unavailable' };
}
