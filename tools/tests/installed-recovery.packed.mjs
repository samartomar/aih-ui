import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { homeEnvironment } from '../consumer/home-environment.mjs';
import { installConsumer, resolvePackage } from '../packages.mjs';
import { createInstalledRoutes, INSTALLED_ROUTE } from '../server/installed-routes.mjs';
import { createInstalledStore } from '../server/installed-maintenance.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { openCatalog, writeCatalog } from './installed-recovery-fixture.mjs';

const run = promisify(execFile);
const childRoot = process.env.AIH_INTERRUPTED_TEST_ROOT;
const fixtureSource = 'changes';
const managementId = 'notes-managed';
const ready = 'ready\n';
const literal = value => ({ literal: value });
const at = name => ({ root: 'project', segments: [literal(name)] });
const write = (id, body, requires, checks) => ({ id, purpose: id, kind: 'file.write', scope: 'project',
  requires, checks, target: at(id + '.md'), content: literal(body) });
const change = {
  schema: 'urn:aihq:core:change:0.1.0', id: 'notes', description: 'Write two fixture notes',
  inputs: {}, materials: [], targets: ['project'], prerequisites: [],
  operations: [write('first', 'first note\n', [], ['ready']), write('second', 'second note\n', ['first'], [])],
  checks: [{ id: 'ready', purpose: 'Check the project is ready', kind: 'file.sha256', target: at('ready.md'),
    sha256: createHash('sha256').update(ready).digest('hex') }],
};

async function host(t, fixture) {
  const routes = createInstalledRoutes(fixture);
  const server = createServer(async (request, response) => {
    if (!await routes.handle(request, response, new URL(request.url, 'http://127.0.0.1').pathname)) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => { routes.close(); server.closeAllConnections(); server.close(); };
  t.after(close);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const session = randomUUID();
  const post = (area, action, body) => fetch(origin + INSTALLED_ROUTE, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-aih-client': session },
    body: JSON.stringify({ binding: fixture.project, ...body, area, action }),
  }).then(response => response.json());
  return { post, close };
}

const approval = prepared => ({ id: prepared.id, reviewDigest: prepared.review.reviewDigest, confirmed: true });
const list = (core, project) => core.list({ target: { project }, scope: 'project' });

if (!childRoot) {
  test('Workbench reviews both recovery choices with the packed Core in a disposable home', async t => {
    for (const key of ['CORE_TGZ', 'CATALOG_TGZ']) assert.ok(process.env[key], `Set ${key} to a reviewed packed artifact.`);
    const root = await mkdtemp(join(tmpdir(), 'aih-interrupted-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const consumer = join(root, 'consumer');
    const packages = ['core', 'catalog'].map(name => resolvePackage({ name, supplied: process.env[name.toUpperCase() + '_TGZ'], log() {} }));
    for (const key of Object.keys(process.env)) if (key.toLowerCase() === 'npm_config_allow_scripts') delete process.env[key];
    installConsumer({ consumerDir: consumer, packages, extraFiles: {}, log() {} });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const env = { ...process.env, ...homeEnvironment(join(root, 'home')), PATH: bin, AIH_INTERRUPTED_TEST_ROOT: root };
    delete env.NODE_TEST_CONTEXT;
    for (const key of Object.keys(env)) if (key !== 'PATH' && key.toLowerCase() === 'path') delete env[key];
    try {
      const { stdout } = await run(process.execPath, ['--test', fileURLToPath(import.meta.url)], { env, windowsHide: true, cwd: root, timeout: 90_000 });
      t.diagnostic(stdout.trim());
    } catch (error) { assert.fail(error.stdout || error.stderr || error.message); }
  });
} else {
  const consumer = join(childRoot, 'consumer');
  const { api: core } = await loadPublic(consumer, '@aihq/core', '.');
  const { api: contracts } = await loadPublic(consumer, '@aihq/core', './contracts');
  const home = await realpath(join(childRoot, 'home'));
  assert.equal(await realpath(process.env.USERPROFILE), home);
  assert.equal(core.resolveStateLocation().root, join(home, ...contracts.stateLocation.root.segments));

  async function projectFor(name) {
    const project = join(childRoot, name);
    await mkdir(join(project, fixtureSource), { recursive: true });
    await writeFile(join(project, fixtureSource, 'notes.json'), JSON.stringify(change));
    await writeFile(join(project, fixtureSource, 'aih-changes.json'), JSON.stringify({ format: 'aih-workbench-changes/1',
      changes: [{ managementId, file: 'notes.json' }] }));
    await writeFile(join(project, 'personal.md'), 'mine\n');
    return { consumer, project, stateDirectory: join(childRoot, name + '-state'), managed: false };
  }

  test('Finish reopens the exact authored selection after the host restarts', async t => {
    const fixture = await projectFor('finish');
    const { project } = fixture;
    const first = await host(t, fixture);
    const read = await first.post('changes', 'read', { path: fixtureSource });
    assert.equal(read.status, 'read', JSON.stringify(read));
    const initial = await first.post('changes', 'prepare', { path: fixtureSource, expectedDigest: read.digest });
    assert.equal(initial.status, 'ready', JSON.stringify(initial));
    const stopped = await first.post('changes', 'apply', approval(initial));
    assert.equal(stopped.status, 'incomplete', JSON.stringify(stopped));
    const interrupted = (await list(core, project)).entries[0];
    assert.equal(interrupted.installState, 'interrupted');
    assert.equal(await readFile(join(project, 'first.md'), 'utf8'), 'first note\n');
    await assert.rejects(readFile(join(project, 'second.md')), { code: 'ENOENT' });
    first.close();

    await writeFile(join(project, 'ready.md'), ready);
    const { post } = await host(t, fixture);
    const overview = await post('maintenance', 'overview');
    assert.equal(overview.installed[0].installState, 'interrupted');
    assert.deepEqual(overview.installed[0].recovery, { canFinish: true });
    const prepared = await post('recovery', 'prepare', { operation: 'finish', managementId, scope: 'project' });
    assert.equal(prepared.status, 'ready', JSON.stringify({ prepared, interrupted }));
    assert.notEqual(prepared.review.reviewDigest, initial.review.reviewDigest);
    await assert.rejects(readFile(join(project, 'second.md')), { code: 'ENOENT' });
    const sourcePath = join(project, fixtureSource, 'notes.json');
    const original = await readFile(sourcePath);
    await writeFile(sourcePath, Buffer.concat([original, Buffer.from('\n')]));
    const stale = await post('recovery', 'apply', approval(prepared));
    assert.equal(stale.code, 'REVIEW_STALE');
    await assert.rejects(readFile(join(project, 'second.md')), { code: 'ENOENT' });
    await writeFile(sourcePath, original);
    const fresh = await post('recovery', 'prepare', { operation: 'finish', managementId, scope: 'project' });
    assert.equal(fresh.status, 'ready');
    const applied = await post('recovery', 'apply', approval(fresh));
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal((await list(core, project)).entries[0].installState, 'complete');
    assert.equal(await readFile(join(project, 'second.md'), 'utf8'), 'second note\n');
  });

  test('Finish refuses a replacement authored interruption with the same change identity and different unwritten input', async t => {
    const fixture = await projectFor('authored-replacement');
    const { project } = fixture;
    const definition = { ...change, inputs: { text: { type: 'string', required: true, maxLength: 80 } },
      operations: [change.operations[0], { ...change.operations[1], content: { input: 'text' } }] };
    const source = join(project, fixtureSource);
    await writeFile(join(source, 'notes.json'), JSON.stringify(definition));
    const originalInputs = { text: 'original note\n' };
    await writeFile(join(source, 'aih-changes.json'), JSON.stringify({ format: 'aih-workbench-changes/1',
      changes: [{ managementId, file: 'notes.json', inputs: originalInputs }] }));
    const first = await host(t, fixture);
    const sourceRead = await first.post('changes', 'read', { path: fixtureSource });
    const prepared = await first.post('changes', 'prepare', { path: fixtureSource, expectedDigest: sourceRead.digest });
    assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
    const original = await first.post('changes', 'apply', approval(prepared));
    assert.equal(original.status, 'incomplete');
    const [originalEntry] = (await list(core, project)).entries;
    assert.equal(originalEntry.lastRun.runId, original.runId);
    first.close();

    const target = { project };
    const remove = await core.prepareRemoval({ target, scope: 'project', removals: [{ managementId }] });
    assert.ok(remove.handle, JSON.stringify(remove));
    assert.equal((await core.apply(remove.handle, { approved: true, origin: 'interactive', reviewDigest: remove.review.reviewDigest })).completion, 'complete');
    const replacement = await core.prepare({ schema: 'urn:aihq:core:change-request:0.1.0', mode: 'vibe', scope: 'project', target,
      changes: [{ managementId, change: definition, inputs: { text: 'replacement note\n' }, requires: [] }] });
    assert.ok(replacement.handle, JSON.stringify(replacement));
    const ran = await core.apply(replacement.handle, { approved: true, origin: 'interactive', reviewDigest: replacement.review.reviewDigest });
    assert.equal(ran.completion, 'incomplete');
    const [entry] = (await list(core, project)).entries;
    assert.equal(entry.change.identity, originalEntry.change.identity);
    assert.notEqual(entry.lastRun.runId, original.runId);
    assert.equal(await readFile(join(project, 'first.md'), 'utf8'), 'first note\n');
    await assert.rejects(readFile(join(project, 'second.md')), { code: 'ENOENT' });
    await writeFile(join(project, 'ready.md'), ready);

    const { post } = await host(t, fixture);
    const declined = await post('recovery', 'prepare', { operation: 'finish', managementId, scope: 'project' });
    assert.equal(declined.code, 'ORIGINAL_SELECTION_UNAVAILABLE');
    assert.equal(declined.id, undefined);
    const overview = await post('maintenance', 'overview');
    assert.equal(overview.installed[0].recovery.canFinish, false);
    await assert.rejects(readFile(join(project, 'second.md')), { code: 'ENOENT' });
  });

  test('Remove reviews Core-owned files even without a source and preserves other files', async t => {
    const fixture = await projectFor('remove');
    const { project } = fixture;
    const request = { schema: 'urn:aihq:core:change-request:0.1.0', mode: 'vibe', scope: 'project', target: { project },
      changes: [{ managementId, change, inputs: {}, requires: [] }] };
    const initial = await core.prepare(request, { logging: 'off' });
    assert.ok(initial.handle, JSON.stringify(initial));
    const stopped = await core.apply(initial.handle, { approved: true, origin: 'interactive', reviewDigest: initial.review.reviewDigest }, { logging: 'off' });
    assert.equal(stopped.completion, 'incomplete');
    const interrupted = (await list(core, project)).entries[0];
    assert.equal(interrupted.installState, 'interrupted');
    await rm(join(project, fixtureSource), { recursive: true });
    const { post } = await host(t, fixture);
    const overview = await post('maintenance', 'overview');
    assert.equal(overview.installed[0].recovery.canFinish, false);
    assert.match(overview.installed[0].recovery.reason, /original source/);
    const unknown = await post('recovery', 'prepare', { operation: 'finish', managementId, scope: 'project' });
    assert.equal(unknown.code, 'ORIGINAL_SELECTION_UNAVAILABLE');
    assert.equal(unknown.id, undefined);
    const prepared = await post('recovery', 'prepare', { operation: 'remove', managementId, scope: 'project' });
    assert.equal(prepared.status, 'ready', JSON.stringify({ prepared, interrupted }));
    assert.equal(await readFile(join(project, 'first.md'), 'utf8'), 'first note\n');
    const applied = await post('recovery', 'apply', approval(prepared));
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.deepEqual((await list(core, project)).entries, []);
    await assert.rejects(readFile(join(project, 'first.md')), { code: 'ENOENT' });
    assert.equal(await readFile(join(project, 'personal.md'), 'utf8'), 'mine\n');
  });

  test('Remove one interrupted change, then Finish its independent survivor without reinstalling the first', async t => {
    const fixture = await projectFor('survivor');
    const { project } = fixture;
    const survivor = 'second-notes-managed';
    const other = { ...change, id: 'other-notes', operations: [
      write('other-first', 'other first note\n', [], ['ready']),
      write('other-second', 'other second note\n', ['other-first'], []),
    ] };
    await writeFile(join(project, fixtureSource, 'other.json'), JSON.stringify(other));
    await writeFile(join(project, fixtureSource, 'aih-changes.json'), JSON.stringify({ format: 'aih-workbench-changes/1',
      changes: [{ managementId, file: 'notes.json' }, { managementId: survivor, file: 'other.json' }] }));
    const durable = createInstalledStore(fixture.stateDirectory);
    let loseRemoveBookkeeping = false;
    const store = { ...durable, update: (project, change) => durable.update(project, state => {
      const next = change(state);
      if (loseRemoveBookkeeping && !Object.hasOwn(next.recoveries, managementId)) throw Error('Fixture interrupted final removal bookkeeping');
      return next;
    }) };
    const first = await host(t, { ...fixture, store });
    const read = await first.post('changes', 'read', { path: fixtureSource });
    const original = await first.post('changes', 'prepare', { path: fixtureSource, expectedDigest: read.digest });
    assert.equal(original.status, 'ready', JSON.stringify(original));
    assert.equal((await first.post('changes', 'apply', approval(original))).status, 'incomplete');
    const before = (await list(core, project)).entries;
    assert.deepEqual(before.map(entry => [entry.managementId, entry.installState]), [[managementId, 'interrupted'], [survivor, 'interrupted']]);

    const remove = await first.post('recovery', 'prepare', { operation: 'remove', managementId, scope: 'project' });
    assert.equal(remove.status, 'ready', JSON.stringify(remove));
    loseRemoveBookkeeping = true;
    assert.equal((await first.post('recovery', 'apply', approval(remove))).status, 'applied');
    await assert.rejects(readFile(join(project, 'first.md')), { code: 'ENOENT' });
    first.close();
    await writeFile(join(project, 'ready.md'), ready);

    const { post } = await host(t, fixture);
    const finish = await post('recovery', 'prepare', { operation: 'finish', managementId: survivor, scope: 'project' });
    assert.equal(finish.status, 'ready', JSON.stringify(finish));
    assert.deepEqual([...new Set(finish.review.steps.map(step => step.managementId))], [survivor]);
    assert.equal((await post('recovery', 'apply', approval(finish))).status, 'applied');
    assert.deepEqual((await list(core, project)).entries.map(entry => [entry.managementId, entry.installState]), [[survivor, 'complete']]);
    await assert.rejects(readFile(join(project, 'first.md')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(project, 'second.md')), { code: 'ENOENT' });
    assert.equal(await readFile(join(project, 'other-second.md'), 'utf8'), 'other second note\n');
  });

  async function catalogInput(fixture, label, text, differentFile) {
    const { project } = fixture;
    const skill = join(project, 'fixture', 'skills', 'recovery-notes');
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), `---\nname: recovery-notes\ndescription: Notes used only as fixture data.\n---\n\n${text}\n`);
    await Promise.all(Array.from({ length: 31 }, (_, index) => writeFile(join(skill, `note-${index}.md`), `${text} ${index}\n`)));
    if (differentFile) await writeFile(join(skill, differentFile), 'Different, unwritten material.\n');
    const directory = join(childRoot, label);
    const items = await writeCatalog(consumer, directory, project);
    assert.equal(items.length, 1);
    return { ...fixture, directory, items };
  }

  async function interruptCatalog(t, inputs) {
    const { project } = inputs;
    const file = fileURLToPath(new URL('./installed-recovery-fixture.mjs', import.meta.url));
    const child = fork(file, ['--apply-catalog', JSON.stringify(inputs)], { cwd: childRoot, windowsHide: true });
    const exited = once(child, 'exit');
    t.after(async () => { child.kill(); await exited; });
    const [started] = await Promise.race([once(child, 'message'), exited.then(exit => assert.fail(`Catalog Apply exited early (${exit}).`))]);
    const firstPath = join(project, started.steps[0].path);
    for (let wait = 0; ; wait++) {
      if (await readFile(firstPath).then(() => true, () => false)) break;
      assert.ok(wait < 500 && child.exitCode === null, 'Core did not write the first reviewed file');
      await pause(10);
    }
    assert.ok(child.kill(), 'stopped the fixture applying process');
    await exited;
    const { entries } = await list(core, project);
    const interrupted = entries.find(entry => entry.installState === 'interrupted');
    assert.ok(interrupted, JSON.stringify(entries));
    return { interrupted, steps: started.steps };
  }

  test('an abrupt Catalog interruption can finish after reopening and reviewing the exact original source', { timeout: 60_000 }, async t => {
    const fixture = await projectFor('catalog-reopen');
    const { project } = fixture;
    const inputs = await catalogInput(fixture, 'catalog-reopen-input', 'Original fixture.');
    const { interrupted, steps } = await interruptCatalog(t, inputs);
    assert.equal(interrupted.lastRun, undefined);
    const reopened = openCatalog(inputs);
    const inventory = await reopened.projectApi.inventory('project');
    assert.equal(inventory.entries[0].recovery.canFinish, false);
    assert.match(inventory.entries[0].recovery.reason, /original source/);
    assert.equal(inventory.entries[0].recovery.reopen, 'content');
    const session = 'explicit-original-review';
    const prepared = await reopened.projectApi.prepare({ client: 'codex', items: inputs.items, session, binding: project });
    assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
    assert.ok(prepared.review.reviewDigest);
    assert.equal((await list(core, project)).entries[0].installState, 'interrupted');
    const applied = await reopened.projectApi.apply({ ...approval(prepared), session });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal((await list(core, project)).entries[0].installState, 'complete');
    for (const step of steps) await readFile(join(project, step.path));
  });

  test('Finish refuses an out-of-band Catalog install with the same management id and data pin but different materials', { timeout: 60_000 }, async t => {
    const fixture = await projectFor('catalog-mismatch');
    const { project } = fixture;
    const inputs = await catalogInput(fixture, 'catalog-original', 'Original fixture.');
    const { interrupted: original, steps: originalSteps } = await interruptCatalog(t, inputs);
    const { managementId } = original;
    const remove = await core.prepareRemoval({ target: { project }, scope: 'project', removals: [{ managementId, clis: ['codex'] }] });
    assert.ok(remove.handle, JSON.stringify(remove));
    const detachedRemoval = await core.apply(remove.handle, { approved: true, origin: 'interactive', reviewDigest: remove.review.reviewDigest });
    assert.equal(detachedRemoval.completion, 'complete');
    const differentFile = basename(originalSteps.at(-1).path);
    assert.notEqual(differentFile, basename(originalSteps[0].path));
    const other = await catalogInput({ ...fixture, stateDirectory: join(childRoot, 'different-host') }, 'catalog-other', 'Original fixture.', differentFile);
    const { interrupted: replacement, steps } = await interruptCatalog(t, other);
    assert.equal(replacement.data?.commit, 'a'.repeat(40));
    for (const key of ['managementId', 'items', 'data', 'origin', 'claims']) assert.deepEqual(replacement[key], original[key], key);
    const restarted = await host(t, { ...fixture, ...openCatalog(inputs), catalogItem: id => inputs.items.find(item => item.id === id) });
    const prepared = await restarted.post('recovery', 'prepare', { operation: 'finish', managementId, scope: 'project' });
    assert.equal(prepared.code, 'ORIGINAL_SELECTION_UNAVAILABLE');
    assert.equal(prepared.id, undefined);
    assert.match(await readFile(join(project, steps[0].path), 'utf8'), /Original fixture/);
    await assert.rejects(readFile(join(project, originalSteps.at(-1).path)), { code: 'ENOENT' });
  });
}
