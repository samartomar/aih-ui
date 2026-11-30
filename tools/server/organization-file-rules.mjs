// Whether a policy lets members leave one organization file out. The file is one file in the project for every CLI, so the
// answer comes from every entry about its name, whichever CLI, scope or repository the entry names.
const lower = value => typeof value === 'string' ? value.toLowerCase() : undefined;
export const sameName = (left, right) => lower(left) !== undefined && lower(left) === lower(right);

// An entry is about a file when it admits that file's change, or fixes or offers its name in any letter case.
const about = (entry, name, identity) => Boolean(entry?.change) && (entry.change.identity === identity ||
  sameName(entry.inputs?.name?.fixed, name) || (Array.isArray(entry.inputs?.name?.choices) && entry.inputs.name.choices.some(value => sameName(value, name))));

export async function removalPermitted(contracts, document, name, changeFor) {
  const derived = await contracts.deriveChangeIdentity({ change: changeFor(name) });
  if (derived?.status !== 'ok' || !Array.isArray(document?.entries)) return false;
  const rows = document.entries.filter(entry => about(entry, name, derived.changeIdentity));
  return rows.length > 0 && rows.every(entry => ['permitted', 'recommended'].includes(entry.obligation) && entry.lifecycle?.remove === true);
}
