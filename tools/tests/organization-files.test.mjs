import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEnterpriseExecution } from '../server/enterprise-core-execution.mjs';
import { checkedFiles, changedFiles } from '../../src/approved/source-files.js';
import { preparedReview } from '../server/project-review.mjs';
import { fileManagementId, groupReviewProblem, ORGANIZATION_GROUP, readLeaveOut } from '../server/organization-files.mjs';

const session = '0'.repeat(36);
const source = { repository: 'o/r', baseBranch: 'main', path: 'p', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40) };
const guide = { name: 'guide.md', text: 'Guide\n', allowUpdates: true, clients: ['codex'] };
const checklist = { name: 'checklist.md', text: 'Checklist\n', allowUpdates: true, allowRemoval: true, clients: ['codex'] };
const other = { name: 'other.md', text: 'Other\n', allowUpdates: true, allowRemoval: true, clients: ['claude-code'] };
const [guideId, checklistId] = [guide, checklist].map(file => fileManagementId(file.name));
const write = managementId => ({ step: 'write', op: 'file.write', managementId, effect: 'create-file', root: 'project', path: 'workbench-organization/x.md' });
const removed = managementId => ({ ...write(managementId), step: 'lifecycle/remove-0', op: 'file.remove', effect: 'remove-file' });

// A stand-in Core that answers as a test says and records what it was asked.
async function fixture(t, { files = [guide, checklist, other], installed = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aih-organization-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publish = async (name, modules) => {
    const folder = join(root, 'node_modules', '@aihq', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '1.0.0', type: 'module',
      exports: Object.fromEntries(Object.keys(modules).map(key => [key, './' + (key.slice(2) || 'index') + '.mjs'])) }));
    for (const [key, text] of Object.entries(modules)) await writeFile(join(folder, (key.slice(2) || 'index') + '.mjs'), text);
  };
  const key = '__organization' + Math.random().toString(36).slice(2);
  const state = globalThis[key] = { calls: [], requests: [], installed, files, text: '{"revision":1}',
    removal: request => ({ status: 'ok', handle: 'removal', entries: request.removals.map(({ managementId }) =>
      ({ managementId, disposition: 'prepared', status: 'ready', members: [{ path: 'p', action: 'remove' }] })), review: { steps: [] } }),
    steps: request => request.changes.map(change => write(change.managementId)) };
  await publish('core', {
    '.': `import { writeFile } from 'node:fs/promises';
      const state = globalThis[${JSON.stringify(key)}];
      export const prepare = async request => { state.calls.push('prepare'); state.requests.push(request); return { status: 'ok', handle: { project: request.target.project },
        review: { request: 'change', scope: 'project', steps: state.steps(request), conflicts: [], reviewDigest: 'digest' } }; };
      export const prepareRemoval = async (request, controls) => { state.calls.push('prepareRemoval'); state.removalRequest = { request, controls }; return state.removal(request); };
      export const prepareUpdate = async () => { state.calls.push('prepareUpdate'); return { status: 'invalid' }; };
      export const apply = async handle => { state.calls.push('apply'); state.applied = handle; await writeFile(handle.project + '/applied.txt', 'x'); return { completion: 'complete', runId: 'run' }; };
      export const checkFiles = async () => ({ fileState: 'match' });
      export const list = async () => ({ status: state.list ?? 'ok', observation: 'complete', entries: state.installed.map(managementId => ({ managementId, change: { identity: 'sha256:x' }, members: [] })) });
      export const resolveStateLocation = () => ({ status: 'ok', root: ${JSON.stringify(join(root, 'state'))} });`,
    './contracts': `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } };`,
    './harness': `export const selectTool = id => ({ status: 'ok', tool: { id, surface: 'cli' } });`,
  });
  await publish('catalog', { './reader': 'export const readRecipe = () => {};' });
  const project = join(root, 'project');
  await mkdir(project);
  const api = createEnterpriseExecution({ consumer: root, sourceConsumer: root, project, catalog: async () => null,
    readPolicy: async () => ({ status: 'ready', text: state.text, source, selection: { files: state.files } }) });
  const prepare = (leaveOut, extra) => api.prepare({ items: [], files: [], organizationFiles: true, leaveOut, client: 'codex', binding: project, source, session, ...extra });
  return { state, api, project, prepare };
}

test('a removal Core refuses for a dependant says so, and one it prepares keeps no such reason', () => {
  const entries = [{ managementId: 'base', disposition: 'retained' }];
  assert.match(preparedReview({ status: 'ok', entries }).reason, /another installed change still requires/);
  assert.equal(preparedReview({ status: 'ok', entries, reason: 'Core said more.' }).reason, 'Core said more.');
  assert.equal(preparedReview({ status: 'ok', entries, handle: {}, review: { reviewDigest: 'd' } }).reason, undefined);
  assert.equal(preparedReview({ status: 'ok', entries: [{ managementId: 'base', disposition: 'absent' }] }).reason, undefined);
});

test('a draft file keeps the permission only while it is on, and nothing else is kept', () => {
  const files = checkedFiles([{ ...guide, clients: ['codex'] }, { ...guide, name: 'b.md', allowRemoval: false }]);
  assert.deepEqual(files, [{ name: 'guide.md', text: 'Guide\n', allowUpdates: true }, { name: 'b.md', text: 'Guide\n', allowUpdates: true }]);
  const on = changedFiles(files, 'guide.md', { allowRemoval: true });
  assert.deepEqual(on.map(file => file.allowRemoval), [true, undefined]);
  assert.deepEqual(changedFiles(on, 'guide.md', { allowRemoval: false }), files, 'clearing it leaves no trace');
  for (const allowRemoval of ['yes', 1, null]) assert.throws(() => checkedFiles([{ ...files[0], allowRemoval }]));
});

test('only a short list of distinct names is read as files to leave out', () => {
  assert.deepEqual(readLeaveOut(undefined), []);
  assert.deepEqual(readLeaveOut(['a.md']), ['a.md']);
  for (const value of [null, 'a.md', {}, [1], ['a.md', 'a.md'], ['x'.repeat(81)], Array.from({ length: 17 }, (_, at) => at + '.md')]) assert.equal(readLeaveOut(value), null);
});

test('the set and its group come from the policy for this client', async t => {
  const { state, prepare } = await fixture(t);
  const result = await prepare([]);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.requests[0].groups, [{ id: ORGANIZATION_GROUP, members: [guideId, checklistId] }]);
  assert.deepEqual(state.requests[0].changes.map(change => [change.managementId, change.inputs.text, change.requires]),
    [[guideId, 'Guide\n', []], [checklistId, 'Checklist\n', []]]);
  assert.deepEqual(result.group.members.map(row => row.name), ['guide.md', 'checklist.md']);
  assert.deepEqual(state.calls, ['prepare']);
});

test('leaving a file out is reviewed as the removal of one managed member, after Core permits that removal', async t => {
  const { state, api, project, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  state.steps = request => [write(guideId), ...(request.groups[0].members.includes(checklistId) ? [] : [removed(checklistId)])];
  const result = await prepare(['checklist.md']);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.calls, ['prepareRemoval', 'prepare']);
  assert.deepEqual(state.removalRequest.request.removals, [{ managementId: checklistId }]);
  assert.equal(state.removalRequest.request.mode, 'enterprise');
  assert.equal(state.removalRequest.controls.organization.provider, 'local', 'the removal is asked for under the policy');
  assert.deepEqual(state.requests[0].groups, [{ id: ORGANIZATION_GROUP, members: [guideId] }]);
  assert.deepEqual(result.group.leftOut, [{ name: 'checklist.md', managementId: checklistId, installed: true, members: [{ path: 'p', action: 'remove' }] }]);
  assert.deepEqual(await readdir(project), []);
  assert.equal((await api.apply({ id: result.id, reviewDigest: 'other', session, confirmed: true })).status, 'unavailable');
  assert.equal((await api.apply({ id: result.id, reviewDigest: 'digest', session, confirmed: true })).status, 'applied');
  assert.deepEqual(state.applied, { project }, 'the held handle is the group review, not the removal that was asked for');
});

test('a policy changed after the review leaves the project as it is', async t => {
  const { state, api, project, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  state.steps = () => [write(guideId), removed(checklistId)];
  const result = await prepare(['checklist.md']);
  state.text = '{"revision":2}';
  assert.equal((await api.apply({ id: result.id, reviewDigest: 'digest', session, confirmed: true })).status, 'rejected');
  assert.deepEqual(await readdir(project), []);
});

test('the browser cannot leave out what the policy does not let members leave out', async t => {
  const { state, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  for (const name of ['guide.md', 'other.md', 'missing.md', 'CHECKLIST.MD', '../checklist.md', '__proto__']) {
    const result = await prepare([name]);
    assert.equal(result.code, 'AUTHORITY_DENIED', name);
    assert.equal(result.id, undefined);
  }
  state.files = [checklist];
  assert.match((await prepare(['checklist.md'])).reason, /Keep at least one/);
  state.files = [guide, { ...checklist, allowRemoval: 'yes' }];
  assert.equal((await prepare(['checklist.md'])).code, 'AUTHORITY_DENIED');
  assert.deepEqual(state.calls, [], 'Core was not asked');
});

test('what Core refuses to remove is refused, and no review is held', async t => {
  const { state, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  const entry = extra => ({ status: 'ok', entries: [{ managementId: checklistId, disposition: 'prepared', status: 'ready', members: [], ...extra }] });
  for (const [label, answer, reason] of [
    ['denied', { ...entry({ status: 'blocked' }), code: 'AUTHORITY_DENIED', reason: 'No entry permits removing it.' }, /No entry permits/],
    ['retained', entry({ disposition: 'retained' }), /still requires/], ['no handle', entry(), /did not prepare the removal/],
    ['absent', { ...entry({ disposition: 'absent' }), handle: 'h' }, /did not prepare/], ['blocked entry', { ...entry({ status: 'blocked' }), handle: 'h' }, /did not prepare/],
    ['another file', { status: 'ok', handle: 'h', entries: [{ managementId: guideId, disposition: 'prepared', status: 'ready' }] }, /did not prepare/],
    ['invalid', { status: 'invalid', problems: [] }, /did not prepare/]]) {
    state.removal = () => answer;
    const result = await prepare(['checklist.md']);
    assert.equal(result.status, 'blocked', label);
    assert.match(result.reason, reason, label);
    assert.equal(result.id, undefined, label);
  }
  assert.ok(!state.calls.includes('prepare'));
});

test('a review that removes anything else, or leaves out nothing, is not held', async t => {
  const { state, api, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  for (const [leaveOut, steps, reason] of [
    [[], [write(guideId), removed(checklistId)], /did not leave out/], [['checklist.md'], [removed(guideId), removed(checklistId)], /did not leave out/],
    [[], [write(guideId), write(checklistId), write('someone-else')], /did not leave out/], [['checklist.md'], [write(guideId)], /Apply the whole set once/]]) {
    state.steps = () => steps;
    const result = await prepare(leaveOut);
    assert.match(result.reason ?? '', reason, JSON.stringify(result));
    assert.equal(result.id, undefined);
    assert.equal((await api.apply({ id: undefined, reviewDigest: 'digest', session, confirmed: true })).status, 'unavailable');
  }
  assert.ok(!state.calls.includes('apply'));
  assert.equal(groupReviewProblem({ steps: [write(guideId), removed(checklistId)] }, { kept: [guide], group: { leftOut: [{ managementId: checklistId, installed: true }] } }), null);
});

test('a file an earlier policy placed is never removed by restating the set', async t => {
  const { state, prepare } = await fixture(t, { installed: [guideId, fileManagementId('earlier.md')] });
  assert.equal((await prepare([])).status, 'ready');
  assert.equal('groups' in state.requests[0], false, 'the group is left as it is');
  assert.match((await prepare(['checklist.md'])).reason, /does not list for this CLI/);
  state.list = 'unavailable';
  assert.match((await prepare([])).reason, /could not read/);
});

test('a file that is not installed is left out without a removal', async t => {
  const { state, prepare } = await fixture(t, { installed: [guideId] });
  const result = await prepare(['checklist.md']);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.calls, ['prepare']);
  assert.deepEqual(state.requests[0].groups[0].members, [guideId]);
});
