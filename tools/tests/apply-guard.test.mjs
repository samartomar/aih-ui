import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { applyLimit, applyRefusal, changeProgram, ownContentDenials, preparedLimit } from '../server/apply-guard.mjs';
import { createApprovedAdapter } from '../server/approved.mjs';
import { createApprovedPersonal } from '../server/approved-personal.mjs';
import { createBatchAdapter } from '../server/batch.mjs';
import { createEnterpriseExecution } from '../server/enterprise-core-execution.mjs';
import { createInstalledChanges } from '../server/installed-changes.mjs';
import { createInstalledMaintenance, createInstalledStore } from '../server/installed-maintenance.mjs';
import { managedRefused } from '../server/managed-host.mjs';
import { createProjectBatch } from '../server/project-batch.mjs';
import { createReadinessAdapter } from '../server/readiness.mjs';

const project = resolve(tmpdir(), 'reviewed-project');
const file = { step: 0, op: 'write', managementId: 'a', sentence: 'Writes a', cantPromise: null, effect: 'create-file', root: 'project', path: 'a/b.md' };
const reviewOf = (steps, extra) => ({ request: 'plan', scope: 'project', steps, conflicts: [], warnings: [], ...extra });

test('the predicate allows known file changes inside the project and nothing else', () => {
  const allowed = [
    ['write', file], ['fetch', { ...file, op: 'fetch' }], ['settings merge', { ...file, op: 'merge', format: 'json', key: 'a', entry: {} }],
    ['authored write', { ...file, op: 'file.write', requires: [], details: {} }], ['authored removal', { ...file, op: 'file.remove', effect: 'remove-file' }],
    ['entries', { ...file, op: 'config.entries', effect: 'replace-file' }], ['member', { ...file, op: 'config.member' }], ['block', { ...file, op: 'text.block' }],
    ['hook group', { ...file, op: 'hook.group' }], ['cleanup', { ...file, op: 'remove', effect: 'remove-file' }], ['unchanged', { ...file, effect: 'unchanged' }],
    ['removal by exact path', { step: 0, op: 'remove', managementId: 'a', sentence: '', cantPromise: null, effect: 'remove-file', path: join(project, 'a', 'b.md') }],
    ['skipped authored operation', { step: 'x', op: 'file.write', managementId: 'a', sentence: '', cantPromise: null, effect: 'skipped', root: 'project', requires: [] }],
    ['file check', { ...file, checks: [{ kind: 'file.sha256' }] }],
  ];
  for (const [label, step] of allowed) assert.equal(applyLimit(reviewOf([step]), project), null, label);
  const refused = [
    // H1: machine trust repairs and exports.
    ['setx', 'program', { ...file, op: 'process.run', effect: 'opaque-process', root: 'user', cantPromise: 'x' }],
    ['user certificate file', 'user', { ...file, op: 'file.write', root: 'user', path: '.aih/ca.pem' }],
    ['user settings block', 'user', { ...file, op: 'text.block', root: 'user', path: '.npmrc' }],
    ['unresolved observation', 'unknown', { ...file, op: 'observation', effect: 'conflict' }],
    // H2: authored changes and client plugin removal.
    ['authored process', 'program', { ...file, op: 'process.run', effect: 'opaque-process', path: undefined, details: { executable: 'node', argv: ['-e', '1'] } }],
    ['authored process hidden behind a file operation', 'program', { ...file, op: 'file.write', details: { executable: 'powershell' } }],
    ['process check', 'program', { ...file, checks: [{ kind: 'process.exit' }] }],
    ['malformed checks', 'program', { ...file, checks: 'process.exit' }],
    ['plugin removal', 'program', { step: 0, op: 'plugin', managementId: 'f', effect: 'run-program', cli: 'claude-code', commands: [{ argv: ['claude', 'plugin', 'uninstall', 'f'] }], presenceCheck: 'none' }],
    ['plugin release with no removal command', 'program', { step: 0, op: 'plugin', managementId: 'f', effect: 'unchanged', commands: [], undo: null, presenceCheck: 'none' }],
    // M6: program steps without commands, and user-root steps at project scope.
    ['tool command restore', 'program', { step: 0, op: 'tool-command', managementId: 'a', effect: 'run-program', program: { argv: ['tool', 'restore'] } }],
    ['tool command record', 'program', { step: 0, op: 'tool-command', managementId: 'a', effect: 'unchanged', program: { argv: ['tool'] } }],
    ['upstream installer', 'program', { ...file, op: 'upstream-installer', effect: 'run-program', program: {} }],
    ['upstream setup', 'program', { ...file, op: 'upstream-setup', effect: 'run-program', program: {} }],
    ['a file step that carries commands', 'program', { ...file, commands: [] }], ['a file step that carries a program', 'program', { ...file, program: {} }],
    ['a file step that carries a presence check', 'program', { ...file, presenceCheck: 'none' }],
    ['run-program effect on a file step', 'program', { ...file, effect: 'run-program' }],
    ['switch-off in the account settings', 'user', { ...file, op: 'text.block', root: 'user', path: '.codex/config.toml' }],
    ['link', 'user', { ...file, op: 'link', root: 'user', to: '.aihq/shared/a', linkType: 'junction' }],
    ['AI setup download', 'unknown', { ...file, op: 'acquire', acquire: {} }], ['download on a file step', 'unknown', { ...file, acquire: {} }],
    ['interpreter on a file step', 'unknown', { ...file, interpreter: {} }],
    ['removal outside the project', 'user', { step: 0, op: 'remove', effect: 'remove-file', path: resolve(tmpdir(), 'elsewhere', 'a') }],
    ['removal of the project folder itself', 'user', { step: 0, op: 'remove', effect: 'remove-file', path: project }],
    ['removal with no known place', 'unknown', { step: 0, op: 'remove', effect: 'remove-file' }],
    ['write with no root', 'user', { ...file, root: undefined }], ['home root', 'user', { ...file, root: 'home' }],
    ['climbing path', 'unknown', { ...file, path: '../outside' }], ['climbing Windows path', 'unknown', { ...file, path: 'a\\..\\..\\outside' }],
    ['absolute path', 'user', { ...file, path: resolve(tmpdir(), 'elsewhere') }], ['no path', 'unknown', { ...file, path: undefined }],
    ['unknown operation', 'unknown', { ...file, op: 'future.operation' }], ['unknown effect', 'unknown', { ...file, effect: 'future-effect' }],
    ['unknown field', 'unknown', { ...file, launches: [] }], ['not a step', 'unknown', null],
  ];
  for (const [label, kind, step] of refused) {
    assert.equal(applyLimit(reviewOf([file, step]), project)?.kind, kind, label);
    assert.equal(applyRefusal(reviewOf([step]), project).status, 'unavailable', label);
    assert.equal(preparedLimit({ status: 'ready' }, reviewOf([step]), project).status, 'review-only', label);
  }
  for (const [label, review] of [['user scope', reviewOf([file], { scope: 'user' })], ['no scope', reviewOf([file], { scope: undefined })],
    ['repair', reviewOf([file], { request: 'repair' })], ['export', reviewOf([file], { request: 'export' })], ['session', reviewOf([file], { request: 'macos-session' })],
    ['environment', reviewOf([file], { environment: {} })], ['no steps', { request: 'plan', scope: 'project' }], ['no review', undefined],
    ['review checks', reviewOf([file], { checks: [{ kind: 'process.exit' }] })]]) assert.ok(applyLimit(review, project), label);
  assert.equal(preparedLimit({ status: 'blocked' }, reviewOf([file], { scope: 'user' }), project), null, 'a blocked review keeps its own answer');
  assert.equal(preparedLimit({ status: 'ready' }, undefined, project).status, 'review-only', 'a ready answer without a review is not held');
});

test('a change document that runs a program, or checks with one, is not prepared', () => {
  const write = { id: 'a', kind: 'file.write', checks: ['after'] };
  assert.equal(changeProgram({ operations: [write], checks: [{ id: 'after', kind: 'file.sha256' }] }), null);
  assert.equal(changeProgram({ operations: [write] }), null);
  for (const document of [{ operations: [{ kind: 'process.run' }] }, { operations: [write], checks: [{ id: 'after', kind: 'process.exit' }] },
    { operations: [write], checks: 'x' }, { operations: [{ kind: 'future' }] }, {}, undefined]) assert.match(changeProgram(document), /does not prepare/);
});

test('own content on a managed host needs its kind and, where the policy lists frameworks, its framework', () => {
  const parts = { plan: { plan: [{ op: 'write', item: 'own.skill.a' }, { op: 'merge', items: ['own.hook.b'] }] },
    contents: [{ framework: { id: 'own-content' }, items: [{ id: 'own.skill.a', kind: 'skill' }, { id: 'own.hook.b', kind: 'hook' }] }] };
  const denied = organization => ownContentDenials(organization, parts).map(row => row.path);
  for (const organization of [undefined, {}, { sources: {} }, { sources: { published: [] } }, { sources: { own: {} } }, { sources: { own: { kinds: 'skill' } } }]) {
    assert.deepEqual(denied(organization), ['own.skill.a', 'own.hook.b'], JSON.stringify(organization));
  }
  assert.deepEqual(denied({ sources: { own: { kinds: ['skill'] } } }), ['own.hook.b']);
  assert.deepEqual(denied({ sources: { own: { kinds: ['skill', 'hook'] } } }), []);
  assert.deepEqual(denied({ sources: { own: { kinds: ['skill', 'hook'] }, frameworks: ['other'] } }), ['own.skill.a', 'own.hook.b']);
  assert.deepEqual(denied({ sources: { own: { kinds: ['skill', 'hook'] }, frameworks: ['own-content'] } }), []);
  assert.equal(ownContentDenials({ sources: { own: { kinds: ['skill'] } } }, { plan: { plan: [] }, contents: [] }).length, 1);
});

const session = '0'.repeat(36);
const policySource = { repository: 'o/r', baseBranch: 'main', path: 'p', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40) };
// A stand-in Core answers with the steps a test names. Every call is recorded, and `apply` writes a file when it is reached.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'aih-apply-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publish = async (name, files) => {
    const folder = join(root, 'node_modules', '@aihq', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '1.0.0', type: 'module',
      exports: Object.fromEntries(Object.keys(files).map(key => [key, './' + (key.slice(2) || 'index') + '.mjs'])) }));
    for (const [key, text] of Object.entries(files)) await writeFile(join(folder, (key.slice(2) || 'index') + '.mjs'), text);
  };
  const state = globalThis.__guard = { calls: [], steps: [file], entries: [], wait: null };
  await publish('core', {
    '.': `import { writeFile } from 'node:fs/promises';
      const state = globalThis.__guard;
      const answer = async (name, request) => { if (state.answer) return { review: { request: 'plan', scope: request.scope, steps: state.steps, conflicts: [], reviewDigest: 'digest' }, ...state.answer }; state.calls.push(name); state.request = request; await state.wait;
        const review = state.lastReview = { request: state.reviewRequest ?? 'plan', scope: state.scope ?? request.scope,
          steps: state.steps, conflicts: [], reviewDigest: 'digest', ...state.reviewFields };
        return { status: 'ok', handle: { project: request.target.project }, entries: [], review }; };
      export const prepare = request => answer('prepare', request), prepareUpdate = request => answer('prepareUpdate', request), prepareRemoval = request => answer('prepareRemoval', request);
      export const apply = async handle => { state.calls.push('apply'); await writeFile(handle.project + '/applied.txt', 'x'); return { completion: 'complete', runId: 'run' }; };
      export const checkFiles = async () => ({ fileState: 'match' });
      export const list = async () => ({ status: 'ok', observation: 'complete', entries: state.entries });
      export const resolveStateLocation = () => ({ status: 'ok', root: state.homeState ?? ${JSON.stringify(join(root, 'state'))} });`,
    './contracts': `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } };
      export const validateFormat = () => ({ status: globalThis.__guard.formatStatus ?? 'ok' });
      export const validateChange = () => ({ status: 'ok' }); export const deriveChangeIdentity = async () => ({ status: 'ok', changeIdentity: 'sha256:x' });
      export const previewAdmission = async () => ({ status: 'ok', value: { admitted: true, denials: [] } });`,
    './harness': `export const selectTool = id => ({ status: 'ok', tool: { id, surface: 'cli' } });`,
  });
  const own = { framework: { id: 'own-content' }, sources: [], items: [{ id: 'own-content.skill.hello', kind: 'skill', name: 'hello', files: [] }] };
  await publish('catalog', {
    './reader': `export const readRecipe = () => {}, planRecipe = () => {}, renderStep = () => {}, aihContent = { files: [], content: { framework: { id: 'aih' }, items: [], sources: [] } };
      export const planInstall = () => ({ status: 'ok', plan: [{ op: 'merge', root: 'project', item: 'own-content.skill.hello' }] });`,
    './node': `export const readLocalSource = () => ({ status: 'ok', source: {}, files: [] });`,
    './source': `export const findItems = () => ({ items: [{}] });`,
    './producer': `export const buildContent = async () => ({ status: 'ok', content: ${JSON.stringify(own)}, generated: [] });`,
  });
  const folder = join(root, 'project');
  await mkdir(join(folder, 'own'), { recursive: true });
  const plan = { status: 'ok', plan: [{ op: 'merge', root: 'project', item: 'one' }] };
  const catalog = async () => ({ authored: [], selectedIds: () => [], catalog: { items: [] }, planning: { profiles: new Map([['codex', { id: 'codex', version: 1 }]]), contents: [], data: null },
    prepareSelection: () => ({ response: { plan }, requestParts: { plan, contents: [], profiles: [], files: [] } }) });
  return { root, state, project: folder, options: { consumer: root, catalog, sourceConsumer: root, project: folder } };
}
const apis = {
  personal: options => createApprovedPersonal(options),
  enterprise: (options, text = '{}') => createEnterpriseExecution({ ...options, readPolicy: async () => ({ status: 'ready', text, source: policySource, selection: {} }) }),
};
const base = { items: [{}], files: [], client: 'codex', source: policySource, session };
const programs = [
  ['tool command', { step: 0, op: 'tool-command', effect: 'run-program', program: { argv: ['tool'] } }],
  ['process', { step: 0, op: 'process.run', effect: 'opaque-process', root: 'project', details: { executable: 'codex' } }],
  ['user root', { ...file, root: 'user' }], ['future operation', { ...file, op: 'future' }],
];

// The one plan a recipe can make whose program Core reviews: a framework's own setup at an exact revision.
const recipe = { plugin: '{}', recipe: '{}', source: { repository: 'https://example.test/r', commit: 'c'.repeat(40) }, choices: {}, proof: true };
const setupStep = { op: 'upstream-setup', root: 'project', framework: 'one', cli: 'codex', command: ['node', 'setup.mjs'] };
async function setupFixture(t, steps = [setupStep]) {
  const context = await fixture(t);
  const plan = { status: 'ok', plan: steps }, profile = { id: 'codex', version: 1 };
  const contents = [{ framework: { id: 'one' }, sources: [], items: [{ id: 'one.skill.a', kind: 'skill', files: [] }] }];
  const source = await context.options.catalog();
  context.options.catalog = async () => ({ ...source, catalog: { items: [{ id: 'one.skill.a' }] },
    prepareRecipe: () => ({ response: { plan, members: { required: [], selected: [] } }, requestParts: { plan, contents, profiles: [profile], files: [], recipeProof: {} } }) });
  return context;
}

for (const mode of ['personal', 'enterprise']) {
  test(`${mode}: an upstream setup is reviewed without an id, names no profile and can never be applied`, async t => {
    const selection = { permittedClients: { one: ['codex'], 'one.skill.a': ['codex'] } };
    const make = options => mode === 'personal' ? createApprovedPersonal(options)
      : createEnterpriseExecution({ ...options, readPolicy: async () => ({ status: 'ready', text: '{}', source: policySource, selection }) });
    const { state, project: folder, options } = await setupFixture(t);
    const api = make(options), request = { ...base, items: [], binding: folder, options: { recipe } };
    // Whatever Core's review shows for it, a setup stays a program: even a review that looks like a file change is not held.
    for (const step of [{ step: 0, op: 'upstream-setup', effect: 'run-program', root: 'project', program: { argv: ['node', 'setup.mjs'] } }, file]) {
      state.steps = [step];
      const result = await api.prepare(request);
      assert.equal(result.status, 'review-only', JSON.stringify(result));
      assert.equal(result.code, 'PROGRAM_REVIEW_ONLY');
      assert.deepEqual([result.id, result.handle], [undefined, undefined]);
      assert.equal(result.review.reviewDigest, 'digest', 'the review is still shown');
      assert.deepEqual(state.request.profiles, [], 'Core is given no client to ask for its version');
      assert.equal('recipeProof' in state.request, false);
      for (const id of [result.id, undefined, null, 'digest', session]) {
        assert.equal((await api.apply({ id, reviewDigest: 'digest', session, confirmed: true, allowPartial: true })).status, 'unavailable');
      }
      assert.equal((await api.cancel({ id: undefined, reviewDigest: 'digest', session })).status, 'unavailable');
    }
    // A review held before it is dropped, so its id cannot stand in for the setup.
    state.steps = [file];
    const held = await api.prepare({ ...base, binding: folder });
    assert.equal(held.status, 'ready');
    assert.equal((await api.prepare(request)).id, undefined);
    assert.equal((await api.apply({ id: held.id, reviewDigest: 'digest', session, confirmed: true })).status, 'unavailable');
    assert.ok(!state.calls.includes('apply'));
    const asked = state.calls.length;
    state.entries = [{ managementId: 'one', claims: [{ cli: 'codex', project: folder }], members: [] }];
    assert.match((await api.prepare({ ...request, operation: 'update', managementId: 'one' })).reason, /beyond/, 'an update never prepares one');
    assert.equal(state.calls.length, asked);
    // At user scope the same setup is reviewed the same way: no id, no handle, and no Apply for any invented one.
    const account = await setupFixture(t, [{ ...setupStep, root: 'user' }]);
    account.state.steps = [{ step: 0, op: 'upstream-setup', effect: 'run-program', root: 'user', program: { argv: ['node', 'setup.mjs'] } }];
    const wide = make(account.options), reviewed = await wide.prepare({ ...request, binding: account.project, scope: 'user' });
    assert.deepEqual([reviewed.status, reviewed.code, reviewed.scope, reviewed.id, reviewed.handle], ['review-only', 'PROGRAM_REVIEW_ONLY', 'user', undefined, undefined]);
    assert.deepEqual([account.state.request.scope, account.state.request.profiles], ['user', []]);
    for (const id of [undefined, null, session, 'digest']) {
      assert.equal((await wide.apply({ id, reviewDigest: 'digest', session, confirmed: true, allowPartial: true })).status, 'unavailable');
    }
    assert.match((await wide.prepare({ ...request, binding: account.project, scope: 'project' })).reason, /Choose the user scope/);
    assert.ok(!account.state.calls.includes('apply'));
    const mixed = await setupFixture(t, [setupStep, { op: 'write', root: 'project', item: 'one.skill.a' }]);
    assert.match((await make(mixed.options).prepare({ ...request, binding: mixed.project })).reason, /beyond/);
    assert.deepEqual(mixed.state.calls, []);
  });

  test(`${mode}: what Core denies or refuses keeps Core's status, code and reason, for a setup and for a plugin, with no id`, async t => {
    const selection = { permittedClients: { one: ['codex'], 'one.skill.a': ['codex'] } };
    const make = options => mode === 'personal' ? createApprovedPersonal(options)
      : createEnterpriseExecution({ ...options, readPolicy: async () => ({ status: 'ready', text: '{}', source: policySource, selection }) });
    for (const [steps, shown] of [[[setupStep], { step: 0, op: 'upstream-setup', effect: 'run-program', root: 'project' }], [[{ op: 'plugin', framework: 'one' }], { step: 0, op: 'plugin', effect: 'run-program', commands: [{ argv: ['codex'] }] }]]) {
      const { state, project: folder, options } = await setupFixture(t, steps);
      const api = make(options), ask = () => api.prepare({ ...base, items: [], binding: folder, options: { recipe } });
      state.steps = [shown];
      for (const answer of [{ status: 'blocked', code: 'AUTHORITY_DENIED', reason: 'Core says the organization denies this.' }, { status: 'refused', code: 'program-unavailable', reason: 'Core says no.' },
        { status: 'invalid', reason: 'Core says invalid.' }, { status: 'ok', code: 'AUTHORITY_DENIED', reason: 'Core denies an update.' }]) {
        state.answer = answer;
        const result = await ask();
        assert.deepEqual([result.status, result.code], [answer.status, answer.code], JSON.stringify(result));
        assert.ok(result.reason.includes(answer.reason));
        assert.deepEqual([result.id, result.handle], [undefined, undefined]);
        for (const id of [undefined, 'x']) assert.equal((await api.apply({ id, reviewDigest: 'digest', session, confirmed: true })).status, 'unavailable');
      }
      // Anything Core would let be applied stays review only, whatever code it carries.
      for (const answer of [{ status: 'ok', handle: {} }, { status: 'ok', handle: {}, entries: [{ status: 'partial' }] }, { status: 'ready', handle: {} }, { status: 'partial', handle: {} }]) {
        state.answer = answer;
        const result = await ask();
        assert.deepEqual([result.status, result.code, result.id], ['review-only', 'PROGRAM_REVIEW_ONLY', undefined], JSON.stringify(answer));
      }
      // A denial is never applicable, whatever else the answer carries: for a program, and for a file change the host could otherwise hold.
      for (const request of [ask, () => api.prepare({ ...base, binding: folder })]) for (const answer of [{ status: 'ok' }, { status: 'ready' }, { status: 'partial' }, { status: 'ok', entries: [{ status: 'partial' }] }]) {
        state.answer = { ...answer, handle: {}, code: 'AUTHORITY_DENIED', reason: 'Core denies this.' };
        state.steps = request === ask ? [shown] : [file];
        const result = await request();
        assert.deepEqual([result.status, result.code, result.id], ['blocked', 'AUTHORITY_DENIED', undefined], JSON.stringify(answer));
        assert.ok(result.reason.includes('Core denies this.'));
      }
      assert.ok(!state.calls.includes('apply'));
    }
  });

  if (mode === 'enterprise') test('a managed host asks for the permit of everything an upstream setup may bring before Core is asked', async t => {
    const { state, project: folder, options } = await setupFixture(t);
    for (const selection of [undefined, {}, { permittedClients: {} }, { permittedClients: { 'one.skill.a': ['claude-code'] } }]) {
      const api = createEnterpriseExecution({ ...options, readPolicy: async () => ({ status: 'ready', text: '{}', source: policySource, selection }) });
      assert.equal((await api.prepare({ ...base, items: [], binding: folder, options: { recipe } })).code, 'AUTHORITY_DENIED');
    }
    assert.deepEqual(state.calls, []);
  });

  test(`${mode}: a review that is not a known file change is shown without an id, at install, update and removal`, async t => {
    const { state, project: folder, options } = await fixture(t);
    const api = apis[mode](options);
    state.entries = [{ managementId: 'one', claims: [{ cli: 'codex', project: folder }], members: [] }];
    for (const operation of ['install', 'update', 'remove']) for (const [label, step] of programs) {
      state.steps = [step];
      const result = await api.prepare({ ...base, binding: folder, operation, managementId: 'one' });
      assert.equal(result.id, undefined, operation + ' ' + label + JSON.stringify(result));
      assert.equal(result.status, 'review-only', operation + ' ' + label);
      assert.ok(result.review, 'the review is still shown');
    }
    state.steps = [file];
    state.scope = 'user';
    assert.equal((await api.prepare({ ...base, binding: folder })).code, 'USER_SCOPE_REVIEW_ONLY', 'the review decides the scope, not the request');
    assert.ok(!state.calls.includes('apply'));
  });

  test(`${mode}: the held review is checked again immediately before Apply`, async t => {
    const { state, project: folder, options } = await fixture(t);
    const api = apis[mode](options);
    state.steps = [structuredClone(file)];
    const prepared = await api.prepare({ ...base, binding: folder });
    assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
    // Whatever made the held review something else between Prepare and Apply, it is not applied.
    state.steps[0].op = 'process.run';
    const outcome = await api.apply({ id: prepared.id, reviewDigest: 'digest', session, confirmed: true });
    assert.equal(outcome.code, 'PROGRAM_REVIEW_ONLY', JSON.stringify(outcome));
    assert.ok(!state.calls.includes('apply'));
  });

  test(`${mode}: removing a whole plugin for one item is refused while another owner holds it`, async t => {
    const { state, project: folder, options } = await fixture(t);
    const api = apis[mode](options);
    const remove = { ...base, items: [], binding: folder, operation: 'remove', managementId: 'plugin', options: { item: 'plugin.skill.a', removalChoice: 'remove-plugin' } };
    state.steps = [file];
    for (const other of [{ cli: 'claude-code', project: folder }, { cli: 'codex', project: folder + '-other' }]) {
      state.entries = [{ managementId: 'plugin', claims: [{ cli: 'codex', project: folder }, other], members: [] }];
      assert.match((await api.prepare(remove)).reason, /all current owners/);
    }
    assert.deepEqual(state.calls, []);
    state.entries = [{ managementId: 'plugin', claims: [{ cli: 'codex', project: folder }], members: [] }];
    assert.equal((await api.prepare(remove)).status, 'ready');
  });

  test(`${mode}: closing drops a review and discards one that is still being prepared`, async t => {
    const { state, project: folder, options } = await fixture(t);
    const api = apis[mode](options), next = apis[mode](options);
    state.steps = [file];
    const held = await api.prepare({ ...base, binding: folder });
    await api.close();
    assert.notEqual((await api.apply({ id: held.id, reviewDigest: 'digest', session, confirmed: true })).status, 'applied');
    let release;
    state.wait = new Promise(done => { release = done; });
    const running = api.prepare({ ...base, binding: folder });
    while (state.calls.filter(name => name === 'prepare').length < 2) await new Promise(done => setTimeout(done, 5));
    assert.match((await next.prepare({ ...base, binding: folder })).reason, /in progress/, 'one lock covers every adapter of this folder');
    await api.close();
    release();
    assert.equal((await running).code, 'REVIEW_STALE');
    state.wait = null;
    assert.ok(!state.calls.includes('apply'));
  });
}

test('a recorded Codex skill can be switched off after a separate home confirmation', async t => {
  const { root, state, project: folder, options } = await fixture(t);
  const home = await realpath(root);
  const { dev, ino } = await stat(home, { bigint: true });
  const prior = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex') });
  t.after(() => { for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  state.homeState = join(home, '.aih', 'core');
  state.reviewRequest = 'removal';
  const envelope = { schema: 'urn:aihq:core:review:0.1.0', target: { project: null }, failureRule: 'A failed step stops this change.',
    warnings: [], reviewDigest: 'd'.repeat(64) };
  state.reviewFields = envelope;
  state.entries = [{ managementId: 'one', framework: 'one', scope: 'user', installState: 'complete',
    claims: [{ cli: 'codex', project: folder }], plugins: [{ cli: 'codex', plugin: 'one', contains: ['one.skill.a'], skills: { 'one.skill.a': 'a' } }] }];
  state.steps = [{ step: 0, op: 'switch-off', managementId: 'one.switch-off.one.skill.a', framework: 'one', item: 'one.skill.a',
    cli: 'codex', clis: ['codex'], plugin: 'one', effect: 'create-file', root: 'user', path: '.codex/config.toml', format: 'toml',
    key: 'one.skill.a', entry: '[[skills.config]]\nname = "one:a"\nenabled = false\n' }];
  let issued;
  const codes = { issue: async identity => { issued = identity; return true; },
    use: async (code, identity) => code === 'review-code' && identity.id === issued.id && identity.digest === issued.digest };
  const api = apis.personal({ ...options, home: { status: 'on', path: home, dev, ino, codes } });
  const homeAllowed = async () => true;
  const prepare = () => api.prepare({ ...base, binding: folder, items: [], scope: 'user', operation: 'remove', managementId: 'one',
    options: { item: 'one.skill.a', removalChoice: 'switch-off' }, homeAllowed });
  const lines = state.steps[0].entry.split('\n');
  for (const ending of ['\n', '\r\n']) {
    state.steps[0].entry = lines.join(ending);
    const callsBefore = state.calls.filter(call => call === 'apply').length;
    const prepared = await prepare();
    assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
    assert.equal(prepared.home.path, home);
    const binding = { id: prepared.id, reviewDigest: envelope.reviewDigest, session, confirmed: true, homeAllowed };
    assert.equal((await api.apply(binding)).code, 'HOME_CONFIRMATION_REQUIRED');
    assert.equal((await api.confirmHome({ ...binding, home, code: 'wrong' })).code, 'HOME_CODE_REQUIRED');
    assert.equal(state.calls.filter(call => call === 'apply').length, callsBefore);
    const confirmation = await api.confirmHome({ ...binding, home, code: 'review-code' });
    assert.equal(confirmation.status, 'confirmed');
    assert.equal((await api.apply({ ...binding, homeConfirmation: confirmation.homeConfirmation })).status, 'applied');
  }
  for (const unexpected of [
    { schema: 'urn:aihq:core:review:1.0.0' },
    { afterApply: [{ op: 'process.run', path: 'unknown' }] },
    { target: { project: null, remote: 'a-different-host' } },
    { target: { project: folder } },
    { origin: 'chosen' },
    { warnings: [{ op: 'process.run' }] },
  ]) {
    state.reviewFields = { ...envelope, ...unexpected };
    const refusal = await prepare();
    assert.equal(refusal.status, 'review-only', JSON.stringify(unexpected));
    assert.equal(refusal.id, undefined);
  }
  state.reviewFields = envelope;
  state.formatStatus = 'invalid';
  assert.equal((await prepare()).status, 'review-only', 'honor the supported Core format validator');
  state.formatStatus = 'ok';
  const fresh = await prepare();
  const freshBinding = { id: fresh.id, reviewDigest: envelope.reviewDigest, session, confirmed: true, homeAllowed };
  const freshConfirmation = await api.confirmHome({ ...freshBinding, home, code: 'review-code' });
  const appsBefore = state.calls.filter(call => call === 'apply').length;
  state.lastReview.afterApply = [{ op: 'process.run' }];
  assert.equal((await api.apply({ ...freshBinding, homeConfirmation: freshConfirmation.homeConfirmation })).code, 'HOME_REVIEW_REFUSED');
  assert.equal(state.calls.filter(call => call === 'apply').length, appsBefore);
  state.steps[0].entry += 'something_unreviewed = true\r\n';
  assert.equal((await prepare()).status, 'review-only');

  const switchedId = 'one.switch-off.one.skill.a', config = join(home, '.codex', 'config.toml');
  state.reviewFields = { ...envelope, target: { project: folder } };
  state.entries.push({ managementId: switchedId, scope: 'user', installState: 'complete',
    switchOff: { framework: 'one', item: 'one.skill.a', cli: 'codex', name: 'one:a' },
    members: [{ kind: 'text-block', blockId: 'one.skill.a', state: 'matching', path: config }] });
  for (const effect of ['replace-file', 'remove-file']) {
    state.steps = [{ step: 0, op: 'remove', effect, path: config, managementId: switchedId }];
    const reversed = await api.prepare({ ...base, binding: folder, items: [], scope: 'user', operation: 'remove',
      managementId: switchedId, homeAllowed });
    assert.equal(reversed.status, 'ready', JSON.stringify(reversed));
    assert.equal(reversed.home.direction, 'on');
    const binding = { id: reversed.id, reviewDigest: envelope.reviewDigest, session, confirmed: true, homeAllowed };
    const confirmation = await api.confirmHome({ ...binding, home, code: 'review-code' });
    assert.equal(confirmation.status, 'confirmed');
    assert.equal((await api.apply({ ...binding, homeConfirmation: confirmation.homeConfirmation })).status, 'applied');
  }
  const enterprise = apis.enterprise({ ...options, home: { status: 'on', path: home, dev, ino, codes } });
  const reverse = () => enterprise.prepare({ ...base, binding: folder, items: [], scope: 'user', operation: 'remove',
    managementId: switchedId, homeAllowed });
  const organization = { id: 'org', admitted: true, denials: [], source: { provider: 'local' }, contentDigest: 'sha256:' + 'e'.repeat(64),
    target: { scope: 'user', client: { id: 'codex', surface: 'cli' }, repository: null }, advisory: [], fulfilment: [], scanSigners: null };
  state.reviewFields.organization = organization;
  const oldInverse = await reverse();
  assert.equal(oldInverse.code, 'CORE_PLUGIN_POLICY_UNAVAILABLE');
  assert.equal(oldInverse.id, undefined);
  state.reviewFields.organization = { ...organization, pluginSkill: { direction: 'off', framework: 'one', item: 'one.skill.a' } };
  assert.equal((await reverse()).code, 'CORE_PLUGIN_POLICY_UNAVAILABLE');
  state.reviewFields.organization = { ...organization, pluginSkill: { direction: 'on', framework: 'one', item: 'one.skill.a' } };
  assert.equal((await reverse()).status, 'ready');
});

test('an Enterprise folder is refused at preview and Prepare unless the policy lists its kinds', async t => {
  const { state, project: folder, options } = await fixture(t);
  state.steps = [file];
  const ask = text => apis.enterprise(options, text);
  const request = { ...base, items: [], binding: folder, options: { folder: { path: 'own' } } };
  for (const sources of [undefined, { published: [] }, { own: { kinds: ['hook'] } }, { own: { kinds: ['skill'] }, frameworks: ['other'] }]) {
    const api = ask(JSON.stringify({ sources }));
    assert.equal((await api.prepare(request)).code, 'AUTHORITY_DENIED', JSON.stringify(sources));
    const shown = await api.preview({ items: [], clients: ['codex'], options: { folder: { path: 'own' } } });
    assert.equal(shown.clients[0].admission.admitted, false, JSON.stringify(shown));
  }
  assert.deepEqual(state.calls, [], 'Core was not asked to prepare');
  const api = ask(JSON.stringify({ sources: { own: { kinds: ['skill'] } } }));
  assert.equal((await api.preview({ items: [], clients: ['codex'], options: { folder: { path: 'own' } } })).clients[0].admission.admitted, true);
  assert.equal((await api.prepare(request)).status, 'ready');
});

test('a managed host refuses to switch off one plugin item before Core is asked', async t => {
  const { state, project: folder, options } = await fixture(t);
  state.entries = [{ managementId: 'plugin', claims: [{ cli: 'codex', project: folder }], members: [] }];
  const result = await apis.enterprise(options).prepare({ ...base, items: [], binding: folder, operation: 'remove', managementId: 'plugin',
    options: { item: 'plugin.skill.a', removalChoice: 'switch-off' } });
  assert.match(result.reason, /organization policy does not prepare it/);
  assert.deepEqual(state.calls, []);
});

test('a batch holds and applies only targets whose own review is a known file change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aih-batch-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['a', 'b']) await mkdir(join(root, name));
  const applied = [], reviews = {};
  const batch = createProjectBatch({ project: root, managed: false, item: id => ({ id }), createApi: folder => ({
    prepare: async () => ({ status: 'ready', id: folder, review: reviews[folder] = reviewOf([structuredClone(folder.endsWith('a') ? { ...file, op: 'process.run' } : file)], { reviewDigest: 'digest' }) }),
    apply: async () => { applied.push(folder); return { status: 'applied' }; } }) });
  const request = { items: ['one'], client: 'codex', session, targets: ['a', 'b'] };
  const approve = result => ({ id: result.id, session, confirmed: true, continuation: 'independent', approved: result.targets.map(({ path }) => ({ path, reviewDigest: 'digest' })) });
  let prepared = await batch.prepare(request);
  assert.deepEqual(prepared.targets.map(target => Boolean(target.id)), [false, true]);
  for (const review of Object.values(reviews)) review.steps[0].effect = 'run-program';
  await batch.apply(approve(prepared));
  assert.deepEqual(applied, []);
  prepared = await batch.prepare(request);
  batch.close();
  assert.equal((await batch.apply(approve(prepared))).status, 'unavailable', 'closing drops the batch review');
});

const write = { id: 'a', kind: 'file.write', scope: 'project', requires: [] };
async function authored(t, document, entries = []) {
  const context = await fixture(t);
  context.state.entries = entries;
  context.state.steps = [file];
  await mkdir(join(context.project, 'changes'));
  await writeFile(join(context.project, 'changes/change.json'), JSON.stringify({ inputs: {}, materials: [], targets: ['project'], ...document }));
  await writeFile(join(context.project, 'changes/aih-changes.json'), JSON.stringify({ format: 'aih-workbench-changes/1', changes: [{ managementId: 'one', file: 'change.json' }] }));
  const changes = createInstalledChanges({ consumer: context.root, project: context.project });
  const read = await changes.read({ path: 'changes', binding: context.project });
  return { ...context, changes, read, prepare: extra => changes.prepare({ path: 'changes', binding: context.project, session, expectedDigest: read.digest, ...extra }) };
}

test('an authored change that runs a program or a process check is read but never prepared', async t => {
  for (const document of [{ operations: [{ ...write, kind: 'process.run', executable: { name: 'node' }, args: ['-e', '1'] }] },
    { operations: [{ ...write, checks: ['after'] }], checks: [{ id: 'after', kind: 'process.exit', executable: { name: 'powershell' } }] }]) {
    const { state, read, prepare } = await authored(t, document, [{ managementId: 'one', change: { identity: 'x' }, members: [] }]);
    assert.equal(read.status, 'read');
    assert.match(read.changes[0].refused, /does not prepare or apply/);
    for (const operation of ['install', 'update']) assert.equal((await prepare({ operation })).code, 'PROGRAM_REFUSED');
    assert.deepEqual(state.calls, []);
  }
});

test('an authored removal or update touches only what Core recorded as an authored change', async t => {
  for (const operation of ['remove', 'update']) {
    const foreign = await authored(t, { operations: [write] }, [{ managementId: 'one', plugins: [{ contains: [] }], members: [] }]);
    const refused = await foreign.prepare({ operation });
    assert.match(refused.reason, /not installed here as an authored change/);
    assert.deepEqual(foreign.state.calls, []);
    const known = await authored(t, { operations: [write] }, [{ managementId: 'one', change: { identity: 'x' }, members: [] }]);
    assert.equal((await known.prepare({ operation })).status, 'ready');
  }
});

test('an authored removal that would run a client is shown without an id, and a held review is checked again', async t => {
  const entries = [{ managementId: 'one', change: { identity: 'x' }, members: [] }];
  const { state, project: folder, changes, prepare } = await authored(t, { operations: [write] }, entries);
  state.steps = [{ step: 0, op: 'plugin', effect: 'run-program', commands: [{ argv: ['claude', 'plugin', 'uninstall', 'x'] }] }];
  const shown = await prepare({ operation: 'remove' });
  assert.equal(shown.status, 'review-only');
  assert.equal(shown.id, undefined);
  state.steps = [structuredClone(file)];
  const held = await prepare({ operation: 'remove' });
  state.steps[0].op = 'tool-command';
  assert.equal((await changes.apply({ id: held.id, reviewDigest: 'digest', session, confirmed: true })).code, 'PROGRAM_REVIEW_ONLY');
  state.steps = [structuredClone(file)];
  const dropped = await prepare({ operation: 'remove' });
  changes.close();
  assert.notEqual((await changes.apply({ id: dropped.id, reviewDigest: 'digest', session, confirmed: true })).status, 'applied');
  assert.ok(!state.calls.includes('apply') && !(await readdir(folder)).includes('applied.txt'));
});

test('accepting an update and starting a trial record a choice and prepare or apply nothing', async t => {
  const { root, state, project: folder } = await fixture(t);
  state.entries = [{ managementId: 'one', data: { repository: 'r', commit: 'a' }, members: [{ state: 'missing' }], installState: 'complete' }];
  const maintenance = createInstalledMaintenance({ consumer: root, project: folder, store: createInstalledStore(root),
    catalog: async () => ({ catalog: { data: { repository: 'r', commit: 'b' } } }) });
  assert.equal((await maintenance.decide({ binding: folder, kind: 'update', managementId: 'one', decision: 'accepted' })).status, 'recorded');
  const { suggestions } = await maintenance.overview({ binding: folder });
  assert.equal((await maintenance.trial({ binding: folder, suggestionId: suggestions[0].id })).status, 'recorded');
  assert.deepEqual(state.calls, []);
});

async function serve(t, adapter) {
  const server = createServer(async (request, response) => {
    if (!await adapter.handle(request, response, new URL(request.url, 'http://x').pathname)) response.writeHead(404).end();
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { adapter.close(); server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return async path => {
    const response = await fetch(origin + path, { method: 'POST', body: '{}', headers: { origin, 'content-type': 'application/json' } });
    return { status: response.status, code: (await response.json()).diagnostics?.[0]?.code };
  };
}

test('a managed host refuses readiness repairs and batch runs before anything handles them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aih-managed-'));
  // The child would answer if it were started, so a refusal here came first.
  await mkdir(join(root, 'consumer'));
  await writeFile(join(root, 'consumer/readiness-child.mjs'), `process.on('message', ({ id }) => process.send({ id, result: { status: 'ok' } }));`);
  const readiness = await serve(t, createReadinessAdapter(root, { managed: () => true }));
  for (const path of ['/api/readiness-repair-prepare', '/api/readiness-repair-apply']) {
    assert.deepEqual(await readiness(path), { status: 403, code: 'MANAGED_PROJECT' }, path);
  }
  const batch = await serve(t, createBatchAdapter(root, { managed: () => true }));
  assert.deepEqual(await batch('/api/batch-run'), { status: 403, code: 'MANAGED_PROJECT' });
  const open = await serve(t, createReadinessAdapter(root, { managed: () => false }));
  assert.equal((await open('/api/readiness-repair-apply')).status, 200);
  // After the hosts above have stopped their child, which runs in this folder.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
});

test('every personal change route is refused on a managed host, also one that is added later', () => {
  for (const name of ['prepare', 'plan', 'render-check', 'apply', 'cancel', 'observe-native', 'added-later']) {
    assert.equal(managedRefused('/api/approved-personal-' + name, 'POST'), true, name);
  }
  assert.equal(managedRefused('/api/approved-personal-inventory', 'GET'), false);
  assert.equal(managedRefused('/api/approved-enterprise-apply', 'POST'), false);
  assert.equal(managedRefused('/api/readiness-check', 'POST'), false);
});

test('a Catalog set that was left and chosen again revives no personal or authored-change review', async t => {
  const { root, state, project: folder } = await authored(t, { operations: [write] });
  state.entries = [{ managementId: 'one', change: { identity: 'x' }, claims: [{ cli: 'codex', project: folder }], members: [] }];
  await mkdir(join(root, 'service'));
  await writeFile(join(root, 'service/core-service.mjs'), `process.stdout.write(JSON.stringify({ ok: true, state: 'read-only', items: [], frameworks: [], problems: [] }));`);
  const adapter = await createApprovedAdapter(root, { summary: { packages: [] }, project: folder, inputs: { directory: root } });
  const server = createServer((request, response) => adapter.handle(request, response, new URL(request.url, 'http://x').pathname));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = async (path, body) => (await fetch(origin + path, { method: 'POST', body: JSON.stringify({ binding: folder, ...body }),
    headers: { origin, 'content-type': 'application/json', 'x-aih-client': session } })).json();
  const routes = [['/api/approved-personal-prepare', '/api/approved-personal-apply', { items: [], operation: 'remove', managementId: 'one', client: 'codex' }, {}]];
  const read = await post('/api/approved-installed', { area: 'changes', action: 'read', path: 'changes' });
  routes.push(['/api/approved-installed', '/api/approved-installed', { area: 'changes', action: 'prepare', path: 'changes', expectedDigest: read.digest }, { area: 'changes', action: 'apply' }]);
  for (const [prepare, apply, request, extra] of routes) {
    const held = await post(prepare, request);
    assert.ok(held.id, JSON.stringify(held));
    adapter.close();
    adapter.activate();
    assert.equal((await post(apply, { ...extra, id: held.id, reviewDigest: 'digest', confirmed: true })).status, 'unavailable', prepare);
    const again = await post(prepare, request);
    adapter.activate();
    assert.equal((await post(apply, { ...extra, id: again.id, reviewDigest: 'digest', confirmed: true })).status, 'unavailable', prepare + ' after choosing a set');
  }
  assert.ok(!state.calls.includes('apply'));
});

test('a drive-relative, empty, absolute or stream path, and a review with no steps, are refused', () => {
  const removal = { step: 0, op: 'remove', managementId: 'a', sentence: '', cantPromise: null, effect: 'remove-file' };
  for (const path of ['C:evil', 'c:', 'C:', 'C:../evil', 'a/.. /../b', 'a/.../b', '', ' ', '.', './', '.\\', '/', '\\evil', '/evil', 'a.md:stream', 'a/b.md::$DATA', 'a:b/c.md', 'a\0.md', join(project, 'a.md')]) {
    const step = { ...file, path };
    assert.ok(applyLimit(reviewOf([step]), project), JSON.stringify(path));
    assert.equal(preparedLimit({ status: 'ready' }, reviewOf([file, step]), project).status, 'review-only', JSON.stringify(path));
    assert.equal(applyRefusal(reviewOf([step]), project).status, 'unavailable', JSON.stringify(path));
  }
  for (const path of ['a.md', 'C:evil', '', join(project, 'a.md') + ':stream', project + '/', resolve(project, '..', 'a.md')]) {
    assert.ok(applyLimit(reviewOf([{ ...removal, path }]), project), 'removal ' + JSON.stringify(path));
  }
  for (const path of ['.claude/settings.json', '.mcp.json', 'a.b/..c.md', 'sp ace/a.md', '.aihq\\x.md']) assert.equal(applyLimit(reviewOf([{ ...file, path }]), project), null, path);
  assert.equal(applyLimit(reviewOf([{ ...removal, path: join(project, '.claude', 'a.md') }]), project), null);
  assert.equal(applyLimit(reviewOf([]), project).kind, 'unknown');
  assert.equal(preparedLimit({ status: 'ready' }, reviewOf([]), project).status, 'review-only');
  assert.equal(applyRefusal(reviewOf([]), project).status, 'unavailable');
});
