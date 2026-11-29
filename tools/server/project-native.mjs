import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { loadPublic } from '../workbench/local-packages.mjs';
import { projectInventory } from './project-review.mjs';

export async function projectNativeObservation({ consumer, core, harness, inventoryProject, client }) {
  const host = { os: process.platform, arch: process.arch };
  const definitions = (harness.nativeClientDefinitions ?? []).filter(definition => definition.client === client)
    .map(({ id, state, platform, clientVersions }) => ({ id, state, platform, clientVersions }));
  if (client !== 'claude-code') return { status:'unavailable', client, host, definitions,
    reason:'Core does not publish a project loading observation for this CLI.' };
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
  for (const entry of inventory.entries) {
    const manifest = entry.localPlugin?.files?.find(file => /(?:^|\/)\.claude-plugin\/plugin\.json$/.test(file));
    if (!manifest || !entry.clis?.includes(client)) continue;
    const expected = await realpath(resolve(inventoryProject, dirname(dirname(manifest)))).catch(() => null);
    const inside = expected && relative(inventoryProject, expected);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
    const matched = read.plugins.filter((plugin, index) => folders[index] && relative(expected, folders[index]) === '');
    result.managedPlugins.push({ managementId: entry.managementId, status: matched.length === 1 ? 'reported-from-managed-folder' : 'not-confirmed',
      ...(matched.length === 1 && { plugin: matched[0].source }) });
  }
  return result;
}
