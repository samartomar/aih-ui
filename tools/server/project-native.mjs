import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { loadPublic } from '../workbench/local-packages.mjs';
import { clientProbesAllowed, clientProbesOff } from '../service/client-probes.mjs';
import { projectInventory } from './project-review.mjs';

const reportedText = value => typeof value === 'string' && value.trim() ? value : undefined;
const differentContent = 'loaded plugin or installed files differ from the expected plugin';
const manifestPattern = /(?:^|[\\/])\.claude-plugin[\\/]plugin\.json$/;

function pluginManifest(project, client, entry) {
  if (entry.clis?.length && !entry.clis.includes(client)) return null;
  const manifest = entry.localPlugin?.files?.find(file => manifestPattern.test(file))
    ?? entry.members?.find(member => manifestPattern.test(member.path))?.path;
  return manifest ? resolve(project, manifest) : null;
}

function manifestState(project, entry, manifestPath) {
  const recorded = (entry.members ?? []).filter(member => relative(resolve(project, member.path), manifestPath) === '');
  return recorded.length === 1 ? recorded[0].state : undefined;
}

async function managedPluginFolder(project, manifestPath) {
  const folder = await realpath(dirname(dirname(manifestPath))).catch(() => null);
  const inside = folder && relative(project, folder);
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? folder : null;
}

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
  const read = await api.observeClaudePlugins({ project: inventoryProject, home: homedir() });
  let inventory = await projectInventory(core, inventoryProject);
  const manifests = new Map();
  if (read.status === 'observed' && inventory.status === 'ready') {
    // Core's inventory supplies file states without digests. Require the manifest bytes
    // to agree on both sides of the final file-state check.
    for (const entry of inventory.entries) {
      const path = pluginManifest(inventoryProject, client, entry);
      if (path && manifestState(inventoryProject, entry, path) === 'matching' && await managedPluginFolder(inventoryProject, path)) {
        manifests.set(path, await readFile(path).catch(() => null));
      }
    }
    if (manifests.size) inventory = await projectInventory(core, inventoryProject);
  }
  const program = {};
  for (const key of ['path', 'sha256']) {
    const value = reportedText(read.client?.[key]);
    if (value) program[key] = value;
  }
  const result = { ...read, ...(Object.keys(program).length && { program }), client, host, definitions,
    ...(inventory.status === 'ready' && { fileObservation: inventory.observation }) };
  if (read.status !== 'observed' || inventory.status !== 'ready') return result;
  const folders = await Promise.all(read.plugins.map(plugin => typeof plugin.path === 'string' && isAbsolute(plugin.path)
    ? realpath(plugin.path).catch(() => null) : null));
  result.managedPlugins = [];
  for (const entry of inventory.entries) {
    const manifestPath = pluginManifest(inventoryProject, client, entry);
    if (!manifestPath) continue;
    const managedFolder = await managedPluginFolder(inventoryProject, manifestPath);
    if (!managedFolder) continue;
    const matched = read.plugins.filter((_, index) => folders[index] && relative(managedFolder, folders[index]) === '');
    const report = matched.length === 1 ? matched[0] : null;
    const members = entry.members ?? [];
    const states = { matching: 0, changed: 0, missing: 0, other: 0 };
    for (const member of members) states[{ matching: 'matching', 'changed-by-you': 'changed', missing: 'missing' }[member.state] ?? 'other']++;
    const row = { managementId: entry.managementId, status: report ? 'reported-from-managed-folder' : 'not-confirmed',
      comparison: 'not-observed', files: states,
      ...(report && { plugin: report.source, loaded: { name: reportedText(report.name), version: reportedText(report.version) } }) };
    // Use the manifest for the expected version only when Core verified the file it recorded.
    const recordedState = manifestState(inventoryProject, entry, manifestPath);
    if (recordedState !== 'matching') {
      if (recordedState === 'changed-by-you' || recordedState === 'missing') {
        row.pinnedContent = 'the files differ: the installed plugin manifest ' +
          (recordedState === 'missing' ? 'Core recorded is missing' : 'differs from what Core recorded') + ', so nothing can be compared';
      } else row.pinnedContent = 'the files could not be compared: Core did not record or did not check the installed plugin manifest';
    } else {
      try {
        const bytes = await readFile(manifestPath);
        const before = manifests.get(manifestPath);
        if (!before || !bytes.equals(before)) row.pinnedContent = 'The installed plugin manifest could not be confirmed during the file check.';
        else {
          const declared = JSON.parse(bytes.toString('utf8'));
          row.expected = { name: reportedText(declared?.name), version: reportedText(declared?.version) };
        }
      } catch { row.pinnedContent = 'the installed plugin manifest could not be read'; }
    }
    const { loaded, expected } = row;
    if (!loaded) {
      row.pinnedContent ??= matched.length ? 'More than one plugin was reported from the installed folder.'
        : 'No plugin was reported from the installed folder.';
    } else if (states.changed || states.missing || (expected?.name && loaded.name && expected.name !== loaded.name)) {
      row.comparison = 'differs';
      row.pinnedContent ??= differentContent;
    } else if (!row.pinnedContent) {
      if (inventory.observation !== 'complete' || states.other) row.pinnedContent = 'Core did not verify all installed plugin files.';
      else if (!expected?.name || !expected.version) row.pinnedContent = 'The recorded plugin manifest did not name the plugin and its version.';
      else if (!loaded.name || !loaded.version) row.pinnedContent = 'The plugin name or version was not reported from the installed folder.';
      else if (expected.version === loaded.version) {
        row.comparison = 'matches';
        row.pinnedContent = 'loaded plugin matches the installed, unchanged files';
      } else {
        row.comparison = 'another-version';
        row.pinnedContent = differentContent;
      }
    }
    result.managedPlugins.push(row);
  }
  return result;
}
