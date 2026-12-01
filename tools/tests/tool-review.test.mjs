import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allowedBuilds, closureSummary, priorCapture, reviewModel, sharedAndSpecific } from '../../src/approved/tool-review.js';
import { companionPlacement } from '../../src/approved/profile-preview.js';
import { resolveProfileChoices } from '../../src/approved/profile-model.js';
import { artifactCacheReadback, plannedDownloads } from '../server/tool-host-check.mjs';

const digest = 'a'.repeat(64);
const acquire = { op: 'acquire', aiSetup: 'x.ai-setup.tool', version: '1.0.0', cell: 'linux-x64', executable: '.aihq/tool/bin/tool',
  qualification: digest, distribution: { file: 'tool.tar.gz', kind: 'native-archive', bytes: 4, sha256: digest, url: 'https://github.com/o/r/releases/tool.tar.gz' } };
const command = { op: 'tool-command', aiSetup: 'x.ai-setup.tool', approval: 'required', argv: ['config', 'set', 'k', 'v'],
  readback: { argv: ['config', 'get', 'k'], expected: 'v' }, restore: { argv: ['config', 'set', 'k', '<prior>'] } };

test('a tool review reads the plan and the qualification it names, and keeps absent facts absent', () => {
  const result = { plan: [acquire, command], platform: { cell: 'linux-x64', host: 'windows-x64' }, qualifications: [
    { sha256: digest, subject: { aiSetup: 'x.ai-setup.tool', cell: 'linux-x64', version: '1.0.0' }, status: 'qualified', date: '2026-11-05', run: 'r',
      members: [{ path: 'tool', executable: true, sha256: 'b'.repeat(64) }] },
    { sha256: 'c'.repeat(64), subject: { aiSetup: 'x.ai-setup.tool', cell: 'linux-x64' }, status: 'blocked', reason: 'no closure' }] };
  const [tool] = reviewModel(result).tools;
  assert.equal(tool.route, 'managed');
  assert.equal(tool.qualification.named, true);
  assert.equal(tool.qualification.others, 1);
  assert.equal(tool.executableSha256, 'b'.repeat(64));
  assert.equal(tool.interpreter, null);
  assert.equal(tool.commands.length, 1);
  const refused = reviewModel({ plan: [], unavailable: [{ item: 'x.ai-setup.tool', cell: 'windows-x64', reason: 'not-qualified' }], qualifications: [], platform: { cell: 'windows-x64' } });
  assert.equal(refused.tools[0].route, 'unavailable');
  assert.equal(refused.tools[0].refusals[0].reason, 'not-qualified');
});

test('prior value capture needs one whole-argument placeholder and a declared readback', () => {
  assert.equal(priorCapture(command).available, true);
  assert.equal(priorCapture({ ...command, restore: undefined }).available, false);
  assert.equal(priorCapture({ ...command, restore: { argv: ['set', '<prior>', '<prior>'] } }).available, false);
  assert.equal(priorCapture({ ...command, readback: undefined }).available, false);
});

test('a wheel closure says which wheels may be built here, and from what', () => {
  const wheel = { name: 'plain', version: '1.0', file: 'plain-1.0-py3-none-any.whl', sha256: digest };
  const built = { ...wheel, name: 'native', version: '2.0', build: { isolated: true, source: { file: 'native-2.0.tar.gz', sha256: 'b'.repeat(64), url: 'https://example.com/n.tar.gz' },
    dependencies: [{ name: 'setuptools', version: '84', file: 's.whl', sha256: 'c'.repeat(64) }], tools: [{ name: 'gcc', version: 'gcc 13', sha256: 'd'.repeat(64) }] } };
  assert.equal(closureSummary([wheel]), '1 qualified wheel · no source build is recorded');
  assert.equal(closureSummary([wheel, built]), '2 qualified wheels · Core may build 1 from pinned source when the qualified bytes are not obtainable or not installable');
  assert.equal(closureSummary(null), 'None recorded');
  assert.deepEqual(allowedBuilds([wheel]), []);
  assert.deepEqual(allowedBuilds([wheel, built]), ['native 2.0 · source native-2.0.tar.gz · ' + 'b'.repeat(64) + ' · built with setuptools 84 · ' + 'c'.repeat(64) +
    ' · host programs observed at qualification: gcc · gcc 13 · ' + 'd'.repeat(64) + ' · a built wheel is never byte-qualified']);
  assert.match(allowedBuilds([{ ...built, build: { source: { url: 'https://example.com/n.tar.gz', sha256: digest } } }])[0],
    /source https:\/\/example\.com\/n\.tar\.gz · a{64} · built with not recorded · host programs observed at qualification: not recorded/);
  assert.match(allowedBuilds([{ ...built, build: { dependencies: [], tools: [] } }])[0], /source not recorded · built with no other wheel · .*: none ·/);
});

test('several CLI targets split into shared steps and each target’s own', () => {
  const shared = { op: 'acquire', aiSetup: 'a' };
  const results = [
    { client: { name: 'One' }, result: { plan: [shared, { op: 'merge', file: '.mcp.json', clis: ['one'] }] } },
    { client: { name: 'Two' }, result: { plan: [{ ...shared }, { op: 'merge', file: 'config.toml', clis: ['two'] }] } }];
  const split = sharedAndSpecific(results);
  assert.deepEqual(split.shared, [shared]);
  assert.deepEqual(split.specific.map(entry => entry.steps[0].file), ['.mcp.json', 'config.toml']);
  assert.equal(sharedAndSpecific(results.slice(0, 1)), null);
});

test('a local artifact folder is read for the exact planned files', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'aih-cache-test-'));
  const good = Buffer.from('exact');
  await writeFile(join(folder, 'good.whl'), good);
  await writeFile(join(folder, 'bad.whl'), 'other');
  const plan = [{ op: 'acquire', aiSetup: 't', distribution: { file: 'good.whl', sha256: createHash('sha256').update(good).digest('hex') },
    closure: [{ file: 'bad.whl', sha256: digest }, { file: 'missing.whl', sha256: digest }, { file: '../escape.whl', sha256: digest }] }];
  assert.equal(plannedDownloads(plan).length, 3);
  const read = await artifactCacheReadback(plan, folder);
  assert.deepEqual(read.files.map(file => file.state), ['present', 'different', 'absent']);
  assert.equal((await artifactCacheReadback(plan, undefined)).configured, false);
});

test('Profile choices say why they are unavailable, and a saved revision that moved is stale', () => {
  const release = 'a'.repeat(64), moved = 'b'.repeat(64);
  const data = { items: [{ id: release + '/x.skill.one', itemId: 'x.skill.one' }, { id: release + '/x.skill.two', itemId: 'x.skill.two' }],
    clients: [{ id: 'claude-code' }, { id: 'codex' }] };
  const allowed = { ...data, items: [data.items[0]], clients: [data.clients[0]] };
  const profile = { items: [release + '/x.skill.one', moved + '/x.skill.one', release + '/x.skill.two', 'gone'], clients: ['claude-code', 'codex', 'kiro'] };
  const choices = resolveProfileChoices(profile, data, allowed);
  assert.deepEqual(choices.items.map(choice => choice.state), ['eligible', 'stale', 'blocked', 'missing']);
  assert.match(choices.items[1].reason, new RegExp(release));
  assert.deepEqual(choices.clients.map(choice => choice.state), ['eligible', 'blocked', 'missing']);
  assert.equal(choices.eligible, false);
});

test('a companion file is placed according to the role reading the Profile', () => {
  assert.match(companionPlacement('individual', false), /does not write it into a project/);
  assert.match(companionPlacement('enterprise', true), /workbench-personal/);
  assert.match(companionPlacement('enterprise', false), /permits no personal project files/);
  assert.match(companionPlacement('admin', false), /does not apply a Profile/);
});
