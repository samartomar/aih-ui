const names = ['core', 'catalog', 'scan'];
const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const text = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function installedVersionInputs(data) {
  const packages = {};
  for (const name of names) {
    const current = data.packages?.[name];
    if (digest.test(current?.sha256 ?? '')) {
      packages[name] = { sha256: current.sha256, ...(sha.test(current.commit ?? '') && { commit: current.commit }) };
    }
  }
  const current = data.catalogPin;
  const catalog = text(current?.repository, 512) && sha.test(current?.commit ?? '')
    ? { repository: current.repository, commit: current.commit } : undefined;
  return { ...(Object.keys(packages).length && { packages }), ...(catalog && { catalog }) };
}

export function readVersionInputs(value) {
  const malformed = () => { throw Error('Invalid pinned Catalog data or package build identity.'); };
  if (!record(value) || Object.keys(value).some(key => !['packages', 'catalog'].includes(key))) malformed();
  if (value.packages !== undefined) {
    if (!record(value.packages)) malformed();
    for (const [name, pin] of Object.entries(value.packages)) {
      if (!names.includes(name) || !record(pin) || Object.keys(pin).some(key => !['sha256', 'commit'].includes(key)) ||
          typeof pin.sha256 !== 'string' || !digest.test(pin.sha256) ||
          (pin.commit !== undefined && (typeof pin.commit !== 'string' || !sha.test(pin.commit)))) malformed();
    }
  }
  const catalog = value.catalog;
  if (catalog !== undefined && (!record(catalog) || Object.keys(catalog).length !== 2 ||
      !text(catalog.repository, 512) || typeof catalog.commit !== 'string' || !sha.test(catalog.commit))) malformed();
  return installedVersionInputs({ packages: value.packages, catalogPin: catalog });
}

export function pinnedInputsUnavailable(pinned, data) {
  const current = installedVersionInputs(data);
  const missing = [];
  for (const [name, pin] of Object.entries(pinned?.packages ?? {})) {
    const installed = current.packages?.[name];
    if (installed?.sha256 !== pin.sha256 || (pin.commit && pin.commit !== installed?.commit)) missing.push(name + ' package build');
  }
  if (pinned?.catalog && (pinned.catalog.repository !== current.catalog?.repository || pinned.catalog.commit !== current.catalog.commit)) {
    missing.push('Catalog data commit');
  }
  return missing;
}
