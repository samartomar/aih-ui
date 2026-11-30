import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRenderedSteps, projectPlanReason, readOwnFolder, readProjectOptions, removalSelection, runsClientProgram, verifiedPlanFiles } from '../server/project-operations.mjs';
import { instructionsChange, instructionsFile, instructionsProblem } from '../server/project-instructions.mjs';
import { currentClaim } from '../server/project-review.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');

test('browser options accept one authored operation and refuse malformed values', () => {
  assert.ok(readProjectOptions({}));
  assert.ok(readProjectOptions({ folder: { path: 'own' } }));
  for (const bad of [{ copy: 'yes' }, { names: { a: 1 } }, { folder: { path: '' } }, { instructions: { text: ' ' } }, { removalChoice: 'all' },
    { recipe: { recipe: 'a', plugin: 'b', source: { repository: 'r', commit: 'main' } } },
    { folder: { path: 'own' }, instructions: { text: 'x' } }]) assert.equal(readProjectOptions(bad), null, JSON.stringify(bad));
});

test('a project plan refuses user files, programs and unreviewed plugin steps', () => {
  const plan = step => ({ status: 'ok', plan: [step] });
  assert.equal(projectPlanReason(plan({ op: 'fetch', root: 'project' }), { scope: 'project' }), null);
  assert.match(projectPlanReason(plan({ op: 'link', root: 'user' }), { scope: 'project' }), /user-wide/);
  assert.equal(projectPlanReason(plan({ op: 'link', root: 'user' }), { scope: 'user' }), null);
  assert.match(projectPlanReason(plan({ op: 'upstream-setup', root: 'user' }), { scope: 'user', plugins: true }), /beyond/);
  assert.match(projectPlanReason(plan({ op: 'plugin' }), { scope: 'user' }), /beyond/);
  assert.equal(projectPlanReason(plan({ op: 'plugin' }), { scope: 'user', plugins: true }), null);
  assert.match(projectPlanReason({ status: 'incomplete', plan: [{}] }, { scope: 'project' }), /complete/);
});

test('own folders stay inside the configured project, including through links', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aih-own-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  await mkdir(project);
  await mkdir(join(root, 'outside'));
  await symlink(join(root, 'outside'), join(project, 'linked'), 'junction');
  for (const path of ['..', '../outside', 'linked', '.', join(root, 'outside')]) {
    await assert.rejects(readOwnFolder({}, project, { path }), /inside the configured project/);
  }
});

test('prepared bytes must match the plan and nothing is fetched without consent', async t => {
  const prepared = await mkdtemp(join(tmpdir(), 'aih-materials-'));
  t.after(() => rm(prepared, { recursive: true, force: true }));
  await mkdir(join(prepared, 'catalog-materials'));
  const ref = { sourceId: 'one', sourcePath: 'a.md', sha256: sha('right') };
  const parts = { plan: { plan: [{ op: 'write', from: ref }] }, contents: [{ framework: { id: 'one' }, items: [],
    sources: [{ id: 'one', kind: 'git', repository: 'https://example.test/one', commit: 'a'.repeat(40) }] }] };
  let fetched = 0;
  const modules = { reader: { aihContent: { files: [] } }, catalogNode: { async fetchSource() { fetched++; return { status: 'refused' }; } } };
  const read = acquire => verifiedPlanFiles(modules, { parts, prepared, staging: prepared, acquire });
  await assert.rejects(read(false), error => error.refusal.code === 'source-missing');
  await assert.rejects(read(true), /GitHub/);
  assert.equal(fetched, 0);
  await writeFile(join(prepared, 'catalog-materials', ref.sha256), 'wrong');
  await assert.rejects(read(false), error => error.refusal.code === 'source-mismatch');
  await writeFile(join(prepared, 'catalog-materials', ref.sha256), 'right');
  assert.equal((await read(false))[0].bytes.toString(), 'right');
});

test('rendered steps report repeatability and both refusals', () => {
  const reader = { renderStep(step, contents, [profile], [file]) {
    if (profile.version !== 1) return { status: 'refused', code: 'profile-mismatch' };
    if (sha(file.bytes) !== step.from.sha256) return { status: 'refused', code: 'source-mismatch' };
    return { status: 'ok', bytes: file.bytes, sha256: sha(file.bytes) };
  } };
  const bytes = Buffer.from('x');
  const [row] = checkRenderedSteps(reader, { files: [{ sourceId: 's', sourcePath: 'p', bytes }], parts: { contents: [], profiles: [{ id: 'c', version: 1 }],
    plan: { plan: [{ op: 'write', path: 'o', render: { name: 'skill' }, from: { sourceId: 's', sourcePath: 'p', sha256: sha(bytes) } }] } } });
  assert.equal(row.identical, true);
  assert.equal(row.alteredSource.code, 'source-mismatch');
  assert.equal(row.otherProfile.code, 'profile-mismatch');
});

test('instructions use the published entry file and one marked block', () => {
  assert.equal(instructionsFile({ places: { rule: { project: { always: { merge: 'markdown', file: 'AGENTS.md' } } } } }), 'AGENTS.md');
  assert.equal(instructionsFile({ places: { rule: { user: { always: { merge: 'markdown', file: '.claude/CLAUDE.md' } } } } }), 'CLAUDE.md');
  assert.equal(instructionsFile({ places: { rule: { project: { always: '.kiro/steering/<name>.md' } } } }), null);
  assert.equal(instructionsChange('AGENTS.md').operations[0].kind, 'text.block');
  assert.equal(instructionsProblem({ text: '<!-- workbench:end project-instructions -->' }), true);
  assert.deepEqual(removalSelection('note', 'codex', {}, 'note'), { removals: [{ managementId: 'note' }] });
  assert.deepEqual(removalSelection('plugin', 'codex', { item: 'plugin.skill.a', removalChoice: 'switch-off' }).resolutions,
    [{ managementId: 'plugin', item: 'plugin.skill.a', choice: 'switch-off' }]);
});

test('a claim without a client belongs only to the instructions block or the switch-off of this client', async () => {
  const entry = { managementId: 'note', change: { identity: 'sha256:x' } };
  const core = { async list() { return { status: 'ok', entries: [entry] }; } };
  assert.ok(!await currentClaim(core, 'p', 'codex', 'note'));
  assert.ok(await currentClaim(core, 'p', 'codex', 'note', 'project', 'note'));
  assert.ok(!await currentClaim(core, 'p', 'codex', 'note', 'user', 'note'));
  entry.switchOff = { cli: 'codex' };
  assert.ok(await currentClaim(core, 'p', 'codex', 'note', 'user'));
  assert.ok(!await currentClaim(core, 'p', 'claude-code', 'note', 'user'));
});

test('native plugin commands are review only', () => {
  assert.equal(runsClientProgram({ steps: [{ op: 'write' }] }), false);
  assert.equal(runsClientProgram({ steps: [{ op: 'plugin', commands: [] }] }), true);
  assert.equal(runsClientProgram({ steps: [{ op: 'remove', commands: [{}] }] }), true);
});
