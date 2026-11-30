import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRenderedSteps, projectPlanReason, readOwnFolder, readProjectOptions, removalSelection, unpermittedItems, verifiedPlanFiles } from '../server/project-operations.mjs';
import { applyLimit } from '../server/apply-guard.mjs';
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
  const setup = { op: 'upstream-setup', root: 'project' };
  assert.equal(projectPlanReason(plan(setup), { scope: 'project', plugins: true, setups: true }), null, 'reviewed only: nothing holds the review');
  assert.match(projectPlanReason(plan(setup), { scope: 'project', plugins: true }), /beyond/);
  assert.match(projectPlanReason(plan(setup), { scope: 'user', setups: true }), /Choose the project scope/);
  for (const other of [{ op: 'write', root: 'project' }, { op: 'fetch', root: 'project' }, { op: 'plugin' }, { op: 'upstream-installer', root: 'project' }, { op: 'tool-command', root: 'project' }]) {
    assert.match(projectPlanReason({ status: 'ok', plan: [setup, other] }, { scope: 'project', plugins: true, setups: true }), /beyond/, other.op);
  }
  assert.match(projectPlanReason(plan({ op: 'upstream-installer', root: 'project' }), { scope: 'project', plugins: true, setups: true }), /beyond/);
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
  const modules = { reader: { aihContent: { files: [] } }, catalogNode: async () => ({ async fetchSource() { fetched++; return { status: 'refused' }; } }) };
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
  const kind = step => applyLimit({ request: 'plan', scope: 'project', steps: [{ effect: 'create-file', root: 'project', path: 'a', ...step }] }, tmpdir())?.kind;
  assert.equal(kind({ op: 'write' }), undefined);
  assert.equal(kind({ op: 'plugin', commands: [] }), 'program');
  assert.equal(kind({ op: 'remove', commands: [{}] }), 'program');
});

test('a recipe needs a permit for every item it places, contains or needs', () => {
  const plan = { recipe: { id: 'base' }, plan: [{ op: 'write', item: 'a.skill.one', clis: ['codex'] }, { op: 'write', contains: ['a.skill.two'] }] };
  const source = { catalog: { items: [{ id: 'a.skill.one', dependencies: ['b.mcp.needed'] }, { id: 'b.mcp.needed', dependencies: ['b.skill.deep'] }] } };
  const options = { recipe: {} }, check = permittedClients => unpermittedItems(source, { plan, contents: [] }, permittedClients && { permittedClients }, 'codex', options);
  const all = { 'a.skill.one': ['codex'], 'a.skill.two': ['codex'], 'b.mcp.needed': ['codex'], 'b.skill.deep': ['codex'] };
  assert.deepEqual(check(all), []);
  for (const id of Object.keys(all)) {
    assert.deepEqual(check({ ...all, [id]: ['claude-code'] }), [id]);
    assert.deepEqual(check({ ...all, [id]: undefined }), [id]);
  }
  assert.equal(check(undefined).length, 4, 'a policy that cannot be read permits nothing');
  const plugin = { recipe: { id: 'base' }, plan: [{ op: 'plugin', framework: 'a' }] };
  const contents = [{ framework: { id: 'a' }, items: [{ id: 'a.skill.one', kind: 'skill' }, { id: 'a.skill.two', kind: 'skill' }] }];
  assert.deepEqual(unpermittedItems({}, { plan: plugin, contents }, { permittedClients: { 'a.skill.one': ['codex'] } }, 'codex', options), ['a.skill.two']);
});
