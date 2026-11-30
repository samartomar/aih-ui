import { readdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const KEY = /^git-sha(?:1:[a-f0-9]{40}|256:[a-f0-9]{64})$/;
const FOLDER = /^(git-sha(?:1|256))-([a-f0-9]{40}|[a-f0-9]{64})$/;
const SHOWN = 500;

/** Exact content units a framework records, by what they are: items, per-client editions, bundles and plugins. */
export function denominators(content) {
  const groups = { item: new Map(), edition: new Map(), bundle: new Map(), plugin: new Map() };
  const add = (group, key, label) => {
    if (typeof key !== 'string' || !KEY.test(key)) return;
    if (!groups[group].has(key)) groups[group].set(key, []);
    groups[group].get(key).push(label);
  };
  for (const item of content.items ?? []) {
    add('item', item.scanKey, item.id);
    for (const [client, edition] of Object.entries(item.editions ?? {})) add('edition', edition?.scanKey, item.id + ' · ' + client);
  }
  for (const bundle of content.bundles ?? []) add('bundle', bundle.scanKey, bundle.id ?? bundle.name ?? 'bundle');
  for (const plugin of content.plugins ?? []) {
    add('plugin', plugin.scanKey, (plugin.id ?? plugin.name ?? 'plugin') + ' · plugin');
    add('plugin', plugin.folderScanKey, (plugin.id ?? plugin.name ?? 'plugin') + ' · plugin folder');
  }
  return groups;
}

async function savedKeys() {
  const directory = process.env.AIH_APPROVED_SCAN_SUMMARIES;
  if (!isAbsolute(directory ?? '')) return [];
  const names = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return names.flatMap(entry => { const match = entry.isDirectory() && FOLDER.exec(entry.name); return match ? [match[1] + ':' + match[2]] : []; });
}

/** Which of a framework's exact keys have no scan among the supplied keys. Catalog decides; this lists them by kind. */
export async function scanCoverage({ framework, scannedKeys, retained, saved }) {
  const [{ checkContent }, { loadApprovedCatalog }] = await Promise.all([import('@aihq/catalog/producer'), import('./approved-source.mjs')]);
  const supplied = [...(Array.isArray(scannedKeys) ? scannedKeys : []), ...(Array.isArray(retained) ? retained : []), ...(saved === true ? await savedKeys() : [])];
  if (supplied.length > 200_000) return { status: 'invalid', reason: 'Supply no more than 200,000 scan keys.' };
  const keys = [...new Set(supplied.filter(key => typeof key === 'string' && KEY.test(key)))];
  const loaded = await loadApprovedCatalog();
  const record = loaded.records?.get(framework);
  if (!record) return { status: 'invalid', reason: 'Choose a Catalog framework.' };
  const checked = await checkContent(record.content, undefined, { scannedKeys: keys });
  if (checked.status !== 'ok') return { status: 'unavailable', reason: 'Catalog could not check this framework (' + checked.status + ').' };
  const missing = new Set(checked.unscannedKeys ?? []);
  const groups = denominators(record.content);
  const result = {};
  for (const [group, entries] of Object.entries(groups)) {
    const rows = [...entries].map(([key, labels]) => ({ key, labels: [...new Set(labels)].slice(0, 8), scanned: !missing.has(key) }));
    const absent = rows.filter(row => !row.scanned);
    result[group] = { total: rows.length, scanned: rows.length - absent.length, missing: absent.slice(0, SHOWN), truncated: absent.length > SHOWN };
  }
  const known = new Set(Object.values(groups).flatMap(map => [...map.keys()]));
  return { status: 'ok', framework: { id: framework, name: record.content.framework?.name }, supplied: keys.length,
    unknownToFramework: keys.filter(key => !known.has(key)).length, denominators: result };
}
