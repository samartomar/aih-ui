import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { loadPublic } from '../workbench/local-packages.mjs';
import { clientProbesAllowed, clientProbesOff } from '../service/client-probes.mjs';
import { projectInventory } from './project-review.mjs';

export async function projectNativeObservation({ consumer, core, harness, inventoryProject, client }) {
  const host = { os: process.platform, arch: process.arch };
  const definitions = (harness.nativeClientDefinitions ?? []).filter(definition => definition.client === client)
    .map(({ id, state, platform, clientVersions }) => ({ id, state, platform, clientVersions }));
  if (client !== 'claude-code') return { status:'unavailable', client, host, definitions,
    reason:'Core does not publish a project loading observation for this CLI.' };
  if (!clientProbesAllowed()) return { ...clientProbesOff, client, host, definitions };
  const { api } = await loadPublic(consumer, '@aihq/core', './harness/runtime');
  if (typeof api.observeClaudePlugins !== 'function') return { status:'unavailable', client, host, definitions,
    reason:'This Core build does not publish Claude Code plugin observation.' };
  const inventory = await projectInventory(core, inventoryProject);
  const read = await api.observeClaudePlugins({ project: inventoryProject, home: homedir() });
  const result = { ...read, client, host, definitions, ...(inventory.status === 'ready' && { fileObservation: inventory.observation }) };
  if (read.status !== 'observed' || inventory.status !== 'ready') return result;
  const folders = await Promise.all(read.plugins.map(plugin => isAbsolute(plugin.path)
    ? realpath(plugin.path).catch(() => null) : null));
  result.managedPlugins = [];
  const manifestPattern = /(?:^|[\\/])\.claude-plugin[\\/]plugin\.json$/;
  for (const entry of inventory.entries) {
    // A plugin Core installed here: its recorded local plugin files, or any member that is a plugin manifest.
    const manifest = entry.localPlugin?.files?.find(file => manifestPattern.test(file)) ?? entry.members?.find(member => manifestPattern.test(member.path))?.path;
    if (!manifest || (entry.clis?.length && !entry.clis.includes(client))) continue;
    const expected = await realpath(resolve(inventoryProject, dirname(dirname(manifest)))).catch(() => null);
    const inside = expected && relative(inventoryProject, expected);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
    const matched = read.plugins.filter((plugin, index) => folders[index] && relative(expected, folders[index]) === '');
    const row = { managementId: entry.managementId, status: matched.length === 1 ? 'reported-from-managed-folder' : 'not-confirmed',
      ...(matched.length === 1 && { plugin: matched[0].source }) };
    // The pinned content: Core's own file states for this install, and the manifest it recorded against what the client loaded.
    const states = { matching: 0, changed: 0, missing: 0, other: 0 };
    for (const member of entry.members ?? []) states[{ matching: 'matching', 'changed-by-you': 'changed', missing: 'missing' }[member.state] ?? 'other']++;
    row.files = states;
    try {
      const declared = JSON.parse(await readFile(resolve(inventoryProject, manifest), 'utf8'));
      row.expected = { name: declared.name, version: declared.version };
      if (matched.length === 1) {
        row.loaded = { name: matched[0].name, version: matched[0].version };
        row.pinnedContent = !states.changed && !states.missing && !states.other && declared.name === matched[0].name && declared.version === matched[0].version
          ? 'loaded plugin matches the installed, unchanged files' : 'loaded plugin or installed files differ from the expected plugin';
      } else row.pinnedContent = 'not loaded by the client, so nothing to compare';
    } catch { row.pinnedContent = 'the installed plugin manifest could not be read'; }
    result.managedPlugins.push(row);
  }
  return result;
}
