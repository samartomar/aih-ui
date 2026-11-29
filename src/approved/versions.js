import { action, downloadJson, facts, field, fileField, hint, node, readStored, section, store } from './dom.js';
import { installedVersionInputs, pinnedInputsUnavailable, readVersionInputs } from './version-inputs.js';
export { installedVersionInputs };

const format = 'aih-workbench-version-reference/1';
const savedKey = 'aih-workbench-version-reference';
const names = ['core', 'catalog', 'scan'];

export function installedVersions(data) {
  return Object.fromEntries(names.flatMap(name => {
    const value = data.packages?.[name];
    const version = typeof value === 'string' ? value : value?.version;
    return version ? [[name, version]] : [];
  }));
}

function unavailableInputs(versions, data, inputs) {
  const installed = installedVersions(data);
  return [...(Object.keys(versions).length ? names.filter(name => (versions[name] ?? null) !== (installed[name] ?? null))
    .map(name => name + ' package version') : []), ...pinnedInputsUnavailable(inputs, data)];
}

export function versionUnavailable(versions, data, inputs) {
  return unavailableInputs(versions, data, inputs).length > 0;
}

function readReference(value) {
  const versions = value?.versions;
  if (value?.format !== format || !versions || Array.isArray(versions) || typeof versions !== 'object' ||
    !Object.keys(versions).length || Object.entries(versions).some(([name, version]) =>
      !names.includes(name) || typeof version !== 'string' || !version.trim() || version.length > 120)) {
    throw new Error('Choose a Workbench version reference with supported package names.');
  }
  return { format, versions: Object.fromEntries(names.filter(name => Object.hasOwn(versions, name)).map(name => [name, versions[name]])),
    inputs: readVersionInputs(value.inputs ?? {}) };
}

function savedReference() {
  try { return readReference(readStored(savedKey, null)); } catch { return null; }
}

export function renderVersionSets(host, api) {
  const installed = installedVersions(api.data);
  const installedInputs = installedVersionInputs(api.data);
  const saved = savedReference();
  const pins = api.draft.versions;
  const inputs = api.draft.versionInputs ?? {};
  const missing = unavailableInputs(pins, api.data, inputs);
  const historical = missing.length > 0;
  const sets = node('select');
  sets.append(new Option('Installed version set', 'installed'));
  if (saved) sets.append(new Option('Saved reference', 'saved'));
  const usingSaved = saved && JSON.stringify(saved.versions) === JSON.stringify(pins) &&
    JSON.stringify(saved.inputs) === JSON.stringify(inputs);
  if (historical && !usingSaved) sets.append(new Option('Version set in this draft', 'draft'));
  sets.value = historical ? usingSaved ? 'saved' : 'draft' : usingSaved && api.draft.versionSet === 'saved' ? 'saved' : 'installed';
  sets.addEventListener('change', () => {
    if (sets.value === 'saved') setPins(saved.versions, saved.inputs);
    else if (sets.value === 'installed') setPins(installed, installedInputs);
    api.change('versionSet', sets.value);
    api.refresh();
  });

  function setPins(versions, versionInputs) {
    api.change('versions', versions);
    api.change('versionInputs', versionInputs);
  }

  function saveReference(value) {
    if (!store(savedKey, value)) throw new Error('The browser could not save this reference.');
  }

  const pin = action('Pin installed versions', () => {
    setPins(installed, installedInputs);
    api.change('versionSet', 'installed');
    api.refresh();
    api.status('Installed versions pinned in this draft.');
  }, true);
  pin.disabled = !Object.keys(installed).length;
  const save = action('Save installed versions as a reference', () => {
    try {
      saveReference({ format, versions: installed, inputs: installedInputs });
      api.refresh();
      api.status('Version reference saved in this browser.');
    } catch (error) { api.status(error.message); }
  });
  save.disabled = !Object.keys(installed).length;
  const controls = node('div', null, 'ix-buttons');
  controls.append(pin, save);
  if (saved) controls.append(action('Export saved reference', () => downloadJson('workbench-version-reference.json', saved)));
  host.append(section('Version set', field('Choose version set', sets),
    fileField('Open a saved version reference', '.json,application/json', async file => {
      if (file.size > 16384) throw new Error('Choose a version reference smaller than 16 KiB.');
      const reference = readReference(JSON.parse(await file.text()));
      if (api.signal.aborted) return;
      saveReference(reference);
      setPins(reference.versions, reference.inputs);
      api.change('versionSet', 'saved');
      api.refresh();
      api.status('Saved reference opened.');
    }, api.status), controls));
  if (historical) {
    host.append(section('Saved reference · unavailable',
      hint('This host cannot open the saved ' + missing.join(', ') + '. Choose matching host inputs before editing Catalog or policy selections.')));
  }
  const rows = (versions, exact) => [
    ...Object.entries(versions).flatMap(([name, version]) => [
      [name + ' version', version], [name + ' source commit', exact.packages?.[name]?.commit],
      [name + ' package SHA-256', exact.packages?.[name]?.sha256],
    ]),
    ['Catalog data repository', exact.catalog?.repository], ['Catalog data commit', exact.catalog?.commit],
  ];
  host.append(section('Installed packages and data', Object.keys(installed).length
    ? facts([...rows(installed, installedInputs), ['Scan evidence release', api.data.scanRelease ?? 'No indexed release supplied']])
    : hint('No installed package versions were supplied.')),
    section('Draft version pins', Object.keys(pins).length ? facts(rows(pins, inputs)) : hint('No versions pinned.')),
    section('Catalog sources', api.data.frameworks.length ? facts(api.data.frameworks.map(f => [f.name, f.sha256 ?? f.state])) :
      hint(api.data.gaps.catalog ?? 'No sources are configured.')));
}
