// Machine inspection against Catalog data: the installed client's version compared with a Catalog tool profile, and one
// tool inspected against selected Catalog items. Both read local files only; no tool, hook or MCP server is started by
// the binding inspection, and the version comparison runs only Core's own bounded `--version` checks, offline.
import { isAbsolute } from 'node:path';
import * as core from '@aihq/core';
import * as harness from '@aihq/core/harness';
import * as runtime from '@aihq/core/harness/runtime';
import * as contracts from '@aihq/catalog/contracts';
import * as reader from '@aihq/catalog/reader';
import { clientProbesAllowed, clientProbesOff } from './client-probes.mjs';
import { loadApprovedCatalog } from './approved-source.mjs';

const text = (value, limit = 500) => typeof value === 'string' ? value.slice(0, limit) : undefined;
const bytes = value => Buffer.from(value, 'utf8');
const exactId = /^([a-f0-9]{64})\/(.+)$/;
const rows = (list, limit, map) => Array.isArray(list) ? list.slice(0, limit).map(map) : [];

function registryIds() {
  const listed = harness.listTools?.();
  const tools = Array.isArray(listed) ? listed : listed?.tools ?? [];
  return new Map(tools.flatMap(tool => [[tool.id, tool.id], ...(tool.aliases ?? []).map(alias => [alias, tool.id])]));
}

function publishedProfile(id) {
  if (!Object.hasOwn(contracts.toolProfiles ?? {}, id)) return null;
  const checked = reader.readToolProfile(bytes(contracts.toolProfiles[id]));
  return checked.status === 'ok' ? JSON.parse(contracts.toolProfiles[id]) : null;
}

function suppliedProfile(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 64 * 1024) return { reason: 'Choose a Catalog tool profile up to 64 KiB.' };
  const checked = reader.readToolProfile(bytes(value));
  if (checked.status !== 'ok') return { reason: 'Catalog does not accept this tool profile (' + (checked.status ?? 'invalid') + ').',
    problems: rows(checked.problems, 10, row => text(row?.message ?? row?.path)) };
  try { return { profile: JSON.parse(value) }; } catch { return { reason: 'The tool profile could not be read as JSON.' }; }
}

/** Compare the installed CLI versions with Catalog tool profiles (published, or one the person supplies). */
export async function inspectAgainstProfile({ tools, profile }) {
  if (typeof core.inspect !== 'function') return { status: 'unavailable', reason: 'Core does not publish machine inspection.' };
  if (!clientProbesAllowed()) return clientProbesOff;
  const known = registryIds();
  const requested = [...new Set(Array.isArray(tools) ? tools : [])].slice(0, 12);
  if (!requested.length || requested.some(id => !known.has(id))) return { status: 'invalid', reason: 'Choose tools Core publishes.' };
  const ids = [...new Set(requested.map(id => known.get(id)))];
  const profiles = [];
  const missing = [];
  let supplied;
  if (profile !== undefined) {
    supplied = suppliedProfile(profile);
    if (!supplied.profile) return { status: 'invalid', reason: supplied.reason, problems: supplied.problems };
    profiles.push(supplied.profile);
  }
  for (const id of ids) {
    if (profiles.some(entry => entry.id === id)) continue;
    const published = publishedProfile(id);
    if (published) profiles.push(published);
    else missing.push(id);
  }
  // Node and Git ride along so the offline probes Core skips (their network checks) are listed beside the version comparison.
  const answer = await core.inspect({ target: [...new Set([...ids, 'node', 'git'])], offline: true, profiles }, { budgetMs: 20000 });
  if (answer.status !== 'ok') return { status: text(answer.status, 30) ?? 'failed', reason: text(answer.reason), problems: rows(answer.problems, 10, row => text(row?.message ?? row?.path)) };
  return {
    status: 'ok', observation: text(answer.observation, 20), package: { name: text(answer.package?.name, 60), version: text(answer.package?.version, 40) },
    requested: ids, profiles: profiles.map(entry => ({ id: text(entry.id, 60), version: entry.version, checkedWith: rows(entry.checkedWith, 6, row => ({ app: text(row?.app, 60), version: text(row?.version, 40), date: text(row?.date, 20) })),
      source: supplied?.profile === entry ? 'supplied' : 'catalog' })), withoutProfile: missing,
    tools: rows(answer.tools, 60, tool => ({ target: text(tool.target, 40), tool: text(tool.tool, 60), label: text(tool.label, 80), state: text(tool.state, 30), selection: text(tool.selection, 30), version: text(tool.version, 40) })),
    versions: rows(answer.versions, 20, row => ({ tool: text(row.tool, 60), installed: text(row.installed, 40) ?? null, comparison: text(row.comparison, 30), reason: text(row.reason, 60), message: text(row.message),
      checkedWith: row.checkedWith && { app: text(row.checkedWith.app, 60), version: text(row.checkedWith.version, 40) }, profile: row.profile && { id: text(row.profile.id, 60), version: row.profile.version } })),
    warnings: rows(answer.warnings, 20, row => ({ code: text(row.code, 60), tool: text(row.tool, 60), message: text(row.message) })),
    checks: rows(answer.checks, 80, row => ({ id: text(row.id, 80), target: text(row.target, 40), outcome: text(row.outcome, 20), reason: text(row.reason, 80), detail: text(row.detail) })),
    observations: rows(answer.observations, 60, row => ({ id: text(row.id, 80), target: text(row.target, 40), detail: text(row.detail) })),
    repairChoices: rows(answer.repairChoices, 20, row => ({ target: text(row.target, 40), kind: text(row.kind, 40), reason: text(row.reason, 80), guidance: text(row.guidance) })),
  };
}

// What the tool is asked about: only facts the exact Catalog record holds, never a value the browser typed.
const bindingKinds = { skill: 'skill', agent: 'agent', command: 'command', rule: 'rule', hook: 'hook', document: 'document', mcp: 'mcp-server' };
const ref = value => value && { framework: text(value.framework, 60), itemId: text(value.itemId, 160) };

function bindingItem(item, content) {
  const kind = bindingKinds[item.kind];
  const keyed = ['skill', 'agent', 'command', 'rule', 'document'].includes(item.kind) ? text(item.name ?? item.id.split('.').at(-1), 120) : item.kind === 'mcp' ? text(item.id.split('.').at(-1), 120) : undefined;
  const runners = item.kind === 'mcp' ? [...new Set((item.server?.packages ?? []).map(entry => entry.runtimeHint).filter(value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(value)))] : [];
  const inputs = Object.keys(item.requirements?.inputs ?? {}).filter(name => /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name)).slice(0, 32);
  const requires = (item.dependencies ?? []).filter(value => typeof value === 'string').slice(0, 32).map(value => ({ framework: value.split('.')[0], itemId: value }));
  return { framework: content.framework.id, itemId: item.id, kind, ...(keyed && { key: keyed }),
    ...(runners.length && { executables: runners }), ...(inputs.length && { inputs }), ...(requires.length && { requires }) };
}

/** Inspect one tool against the chosen Catalog items and this host's project folder. */
export async function inspectBinding({ tool, ids, hostProject }) {
  if (typeof runtime.inspectToolHost !== 'function') return { status: 'unavailable', reason: 'Core does not publish tool-host inspection.' };
  if (!isAbsolute(hostProject ?? '')) return { status: 'unavailable', reason: 'No project folder is connected to this host.' };
  const known = registryIds();
  if (!known.has(tool)) return { status: 'invalid', reason: 'Choose a tool Core publishes.' };
  if (!Array.isArray(ids) || !ids.length || ids.length > 16 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string')) {
    return { status: 'invalid', reason: 'Choose up to 16 exact Catalog items.' };
  }
  const catalog = await loadApprovedCatalog();
  if (!catalog.records) return { status: 'unavailable', reason: 'The public Catalog content reader is unavailable.' };
  const items = [];
  const notBound = [];
  for (const id of ids) {
    const match = exactId.exec(id);
    const record = match && catalog.records.get(match[1]);
    const found = record && reader.getItem(record.content, match[2]);
    if (found?.status !== 'ok') return { status: 'invalid', reason: 'An exact Catalog item is unavailable.' };
    if (Object.hasOwn(bindingKinds, found.item.kind)) items.push(bindingItem(found.item, record.content));
    else notBound.push({ itemId: text(found.item.id, 160), kind: text(found.item.kind, 30), reason: 'This kind of item has no tool binding to inspect.' });
  }
  if (!items.length) return { status: 'invalid', reason: 'None of the chosen items has a tool binding to inspect.', notBound };
  const answer = await runtime.inspectToolHost({ tool: known.get(tool), project: hostProject, items }, { budgetMs: 10000 });
  const copy = value => ({ state: text(value?.state, 20), paths: rows(value?.paths, 8, path => text(path, 300)), reason: text(value?.reason, 80) });
  return {
    status: text(answer.status, 30), observation: text(answer.observation, 20), code: text(answer.code, 60), reason: text(answer.reason),
    problems: rows(answer.problems, 10, row => text(row?.message ?? row?.reason)), notBound,
    tool: { id: text(answer.tool?.id, 60) ?? known.get(tool), label: text(answer.tool?.label, 80) }, binding: text(answer.binding?.digest, 80),
    platform: answer.platform && { os: text(answer.platform.os, 20), arch: text(answer.platform.arch, 20) },
    installedVersion: answer.installedVersion && { state: text(answer.installedVersion.state, 20), version: text(answer.installedVersion.version, 40), source: text(answer.installedVersion.source, 80), reason: text(answer.installedVersion.reason, 80) },
    stale: typeof answer.stale === 'boolean' ? answer.stale : text(answer.stale, 20),
    items: rows(answer.items, 20, row => ({ ...ref(row), kind: text(row.kind, 30), key: text(row.key, 120), observedVersion: text(row.observedVersion, 40), stale: typeof row.stale === 'boolean' ? row.stale : text(row.stale, 20),
      executables: rows(row.executables, 12, entry => ({ name: text(entry.name, 60), state: text(entry.state, 20) })),
      copies: row.copies && Object.fromEntries(['user', 'parentFolders', 'plugins'].map(where => [where, copy(row.copies[where])])),
      inputs: rows(row.inputs, 32, entry => text(entry, 128)) })),
    hostBlockers: rows(answer.hostBlockers, 60, row => ({ code: text(row.code, 60), item: ref(row.item), executable: text(row.executable, 60), input: text(row.input, 128), dependency: ref(row.dependency) })),
    warnings: rows(answer.warnings, 60, row => ({ code: text(row.code, 60), item: ref(row.item), key: text(row.key, 120), where: text(row.where, 40), path: text(row.path, 300), what: text(row.what, 300) })),
    unchecked: rows(answer.unchecked, 80, row => ({ fact: text(row.fact, 80), item: ref(row.item), executable: text(row.executable, 60), reason: text(row.reason, 80) })),
  };
}
