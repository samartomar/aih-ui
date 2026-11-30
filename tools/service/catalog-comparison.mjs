import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import * as contracts from '@aihq/catalog/contracts';
import * as reader from '@aihq/catalog/reader';

const unavailable = reason => ({ status: 'unavailable', reason });
const scopes = ['project', 'user'];
const cells = /^(windows|darwin|linux)-(x64|arm64)$/;
const clientList = value => Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string'))].slice(0, 16) : [];

function readProfile(id) {
  if (!Object.hasOwn(contracts.toolProfiles ?? {}, id)) return null;
  const checked = reader.readToolProfile(Buffer.from(contracts.toolProfiles[id]));
  return checked.status === 'ok' ? checked.profile : null;
}

export function clientProfiles({ clients }) {
  const ids = clientList(clients);
  if (!ids.length) return unavailable('Choose the client profiles to compare.');
  return { status: 'ok', profiles: ids.map(id => ({ id, profile: readProfile(id) })) };
}

// Qualifications come only from the host's prepared inputs, at the same Catalog revision.
async function qualifications(data) {
  const root = process.env.AIH_APPROVED_CATALOG_INPUTS;
  if (!data || !isAbsolute(root ?? '')) return [];
  try {
    const pinned = JSON.parse(await readFile(join(root, 'public', 'workbench', 'tool-setup-data.json'), 'utf8'));
    if (pinned.source?.repository !== data.repository || pinned.source.commit !== data.commit) return [];
    return Object.entries(pinned.qualifications ?? {}).flatMap(([digest, record]) => {
      const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
      const read = createHash('sha256').update(bytes).digest('hex') === digest ? reader.readQualification(bytes) : null;
      return read?.status === 'ok' ? [read.qualification] : [];
    });
  } catch { return []; }
}

function dependencies(id, contents) {
  const found = new Set(), pending = [id];
  while (pending.length && found.size < 64) {
    const item = contents.flatMap(content => content.items).find(entry => entry.id === pending[0]);
    pending.shift();
    for (const needed of item?.dependencies ?? []) if (needed !== id && !found.has(needed)) {
      found.add(needed);
      pending.push(needed);
    }
  }
  return [...found];
}

function reasons(result) {
  return [...(result.missing ?? []).map(row => [row.reason, row.dependency].filter(Boolean).join(': ')),
    ...(result.unavailable ?? []).map(row => [row.reason, row.cause, row.detail].filter(Boolean).join(': ')),
    ...(result.clashes ?? []).map(row => ['clash', row.reason, row.path].filter(Boolean).join(': ')),
    ...(result.problems ?? []).map(row => row.message), ...(result.reason ? [result.reason] : [])];
}

// `record` and `contents` are the exact document the caller selected and the documents that can serve its dependencies.
export async function itemAvailability({ record, contents, data }, { clients, platform }) {
  const ids = clientList(clients);
  const cell = cells.test(platform ?? '') ? platform : undefined;
  if (!ids.length) return unavailable('Choose the clients to check.');
  const { item } = record;
  const needed = dependencies(item.id, contents);
  const records = await qualifications(data);
  const options = { data, qualifications: records, ...(cell && { cell }) };
  const rows = ids.flatMap(client => {
    const profile = readProfile(client);
    return scopes.map(scope => {
      if (!profile) return { client, scope, available: false, how: 'none', reason: 'no-profile',
        reasons: ['Catalog publishes no tool profile for this client.'] };
      const fit = reader.availability(item, profile, { contents, scope, ...options });
      const plan = reader.planInstall([item.id], contents, [profile], { scope, ...options });
      const complete = needed.length ? reader.planInstall([item.id, ...needed], contents, [profile], { scope, ...options }) : null;
      return { client, scope, profileVersion: profile.version, ...fit, planStatus: plan.status, reasons: reasons(plan),
        places: [...new Set((plan.plan ?? []).filter(step => step.item === item.id || step.items?.includes(item.id))
          .map(step => [step.op, step.path ?? step.file ?? step.into].filter(Boolean).join(' ')))].slice(0, 12),
        ...(complete && { withDependencies: { items: needed, status: complete.status, reasons: reasons(complete) } }) };
    });
  });
  return { status: 'ok', item: item.id, kind: item.kind, platform: cell ?? null, dependencies: needed,
    editions: Object.keys(item.editions ?? {}), rows,
    qualifications: records.filter(entry => entry.subject.aiSetup === item.id).map(({ subject, result }) =>
      ({ platform: subject.cell, status: result.status, reason: result.reason ?? null, date: result.date ?? null })) };
}

// The same members and choices through every client the recipe or the caller names. One client's route covers only that client.
export function recipeRoutes({ recipe, sha256 }, { contents, data }, { clients, scope, source, choices }) {
  const ids = [...new Set([...Object.keys(recipe.routes ?? {}), ...clientList(clients)])].slice(0, 16);
  const frameworks = new Set([recipe.framework, ...(recipe.frameworks ?? [])].filter(Boolean));
  const documents = contents.filter(content => frameworks.has(content.framework.id));
  const picked = (recipe.options ?? []).map(option => ({ id: option.id, pick: option.pick,
    offered: option.items.map(member => member.item),
    chosen: choices?.[option.id] ?? option.items.filter(member => member.preTicked).map(member => member.item) }));
  const wanted = [...recipe.members.filter(member => member.preTicked).map(member => member.item), ...picked.flatMap(option => option.chosen)];
  const routes = ids.map(client => {
    const profile = readProfile(client);
    const declared = recipe.routes?.[client] ?? null;
    if (!profile) return { client, declared, reviewable: false, reasons: ['Catalog publishes no tool profile for this client.'] };
    if (!declared) return { client, declared, profileVersion: profile.version, reviewable: false, operations: [], usable: [], omitted: wanted,
      prerequisites: [], warnings: [], reasons: ['This recipe declares no route for this client.'] };
    const result = reader.planRecipe(recipe, documents, [profile], choices ?? {}, { scope, source, data });
    const steps = result.plan ?? [];
    const fallback = (result.warnings ?? []).find(warning => warning.route)?.route ?? null;
    const operations = [...new Set(steps.map(step => step.op))];
    // A native plugin or an upstream program installs the framework as one unit, so its members are not separate steps.
    const whole = operations.some(op => op === 'plugin' || op === 'upstream-setup');
    const placed = new Set(steps.flatMap(step => [step.item, ...(step.items ?? []), ...(step.contains ?? [])]).filter(Boolean));
    return { client, declared, used: fallback?.to ?? declared, status: result.status, profileVersion: profile.version,
      operations, steps: steps.length, whole, usable: whole ? wanted : wanted.filter(id => placed.has(id)),
      omitted: whole ? [] : wanted.filter(id => !placed.has(id)), kinds: recipe.clis?.[client] ?? null, fallback,
      prerequisites: [...(recipe.requires ?? []), ...(recipe.setup?.[client]?.needs ?? [])],
      reviewable: result.status === 'ok' && steps.length > 0 && operations.every(op => ['write', 'merge', 'link'].includes(op)),
      warnings: [...new Set((result.warnings ?? []).map(warning => warning.code))], reasons: reasons(result), origin: result.recipe ?? null,
      commands: steps.filter(step => step.op === 'upstream-setup').map(step => step.command),
      plugin: recipe.plugins?.[client] ?? null, setup: recipe.setup?.[client] ?? null };
  });
  return { status: 'ok', id: recipe.id, kind: recipe.kind, sha256, scope, options: picked, overrides: recipe.overrides ?? [],
    required: recipe.members.filter(member => member.preTicked).map(member => member.item), routes };
}
