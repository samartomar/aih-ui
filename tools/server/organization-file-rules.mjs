// Whether a policy lets members leave one organization file out. The file is one file in the project for every CLI, so the
// answer comes from every entry about its name, whichever CLI, scope or repository the entry names.
const lower = value => typeof value === 'string' ? value.toLowerCase() : undefined;
export const sameName = (left, right) => lower(left) !== undefined && lower(left) === lower(right);

// An entry is about a file when it admits that file's change, or fixes or offers its name in any letter case.
const about = (entry, name, identity) => Boolean(entry?.change) && (entry.change.identity === identity ||
  sameName(entry.inputs?.name?.fixed, name) || (Array.isArray(entry.inputs?.name?.choices) && entry.inputs.name.choices.some(value => sameName(value, name))));

const named = entry => typeof entry.inputs?.name?.fixed === 'string' ||
  (Array.isArray(entry.inputs?.name?.choices) && entry.inputs.name.choices.length > 0 && entry.inputs.name.choices.every(value => typeof value === 'string'));

export async function removalPermitted(contracts, document, name, { changeFor, personal }) {
  const [derived, own] = await Promise.all([contracts.deriveChangeIdentity({ change: changeFor(name) }), contracts.deriveChangeIdentity({ change: personal })]);
  if (derived?.status !== 'ok' || own?.status !== 'ok' || !Array.isArray(document?.entries)) return false;
  // An entry that names no file can be about this one in another letter case. Its identity alone does not say.
  if (document.entries.some(entry => entry?.change && !named(entry) && ![derived.changeIdentity, own.changeIdentity].includes(entry.change.identity))) return false;
  const rows = document.entries.filter(entry => about(entry, name, derived.changeIdentity));
  return rows.length > 0 && rows.every(entry => ['permitted', 'recommended'].includes(entry.obligation) && entry.lifecycle?.remove === true);
}
