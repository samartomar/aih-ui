import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEnterpriseExecution } from '../server/enterprise-core-execution.mjs';
import { checkedFiles, changedFiles } from '../../src/approved/source-files.js';
import { effectiveOf } from '../server/policy-record.mjs';
import { preparedReview } from '../server/project-review.mjs';
import { removalPermitted } from '../server/organization-file-rules.mjs';
import { fileManagementId, groupIdOf, groupReviewProblem, readLeaveOut } from '../server/organization-files.mjs';

const session = '0'.repeat(36);
const source = { repository: 'o/r', baseBranch: 'main', path: 'p', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40) };
const guide = { name: 'guide.md', text: 'Guide\n', allowUpdates: true, clients: ['codex'] };
const checklist = { name: 'checklist.md', text: 'Checklist\n', allowUpdates: true, allowRemoval: true, clients: ['codex'] };
const other = { name: 'other.md', text: 'Other\n', allowUpdates: true, allowRemoval: true, clients: ['claude-code'] };
const [guideId, checklistId] = [guide, checklist].map(file => fileManagementId(file.name));
const write = managementId => ({ step: 'write', op: 'file.write', managementId, effect: 'create-file', root: 'project', path: 'workbench-organization/x.md' });
const removed = managementId => ({ ...write(managementId), step: 'lifecycle/remove-0', op: 'file.remove', effect: 'remove-file' });

const entryFor = ({ name, clients, allowRemoval, obligation = 'permitted' }) => ({ obligation, clients, change: { identity: 'sha256:' + name }, inputs: { name: { fixed: name } }, lifecycle: { replace: true, ...(allowRemoval === true && { remove: true }) } });
const groupOf = clients => groupIdOf(clients.split('.'));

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
  const state = globalThis[key] = { calls: [], requests: [], installed, files, text: undefined,
    removal: request => ({ status: 'ok', handle: 'removal', entries: request.removals.map(({ managementId }) =>
      ({ managementId, disposition: 'prepared', status: 'ready', members: [{ path: 'p', action: 'remove' }] })), review: { steps: [] } }),
    steps: request => request.changes.map(change => write(change.managementId)) };
  await publish('core', {
    '.': `import { writeFile } from 'node:fs/promises';
      const state = globalThis[${JSON.stringify(key)}];
      export const prepare = async request => { state.calls.push('prepare'); state.requests.push(request); return { status: 'ok', handle: { project: request.target.project },
        review: { request: 'change', scope: 'project', steps: state.steps(request), conflicts: [], reviewDigest: 'digest' }, ...state.answer }; };
      export const prepareRemoval = async (request, controls) => { state.calls.push('prepareRemoval'); state.removalRequest = { request, controls }; return state.removal(request); };
      export const prepareUpdate = async () => { state.calls.push('prepareUpdate'); return { status: 'invalid' }; };
      export const apply = async handle => { state.calls.push('apply'); state.applied = handle; await writeFile(handle.project + '/applied.txt', 'x'); return { completion: 'complete', runId: 'run' }; };
      export const checkFiles = async () => ({ fileState: 'match' });
      export const list = async () => ({ status: state.list ?? 'ok', observation: 'complete', entries: state.installed.map(value => value.managementId ? value : ({ managementId: value, change: { identity: 'sha256:x' }, members: [{}] })) });
      export const resolveStateLocation = () => ({ status: 'ok', root: ${JSON.stringify(join(root, 'state'))} });`,
    './contracts': `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } };
      export const deriveChangeIdentity = async ({ change }) => ({ status: 'ok', changeIdentity: 'sha256:' + (change.operations[0].target.segments[1].literal ?? 'personal') });`,
    './harness': `export const selectTool = id => ({ status: 'ok', tool: { id, surface: 'cli' } });`,
  });
  await publish('catalog', { './reader': 'export const readRecipe = () => {};' });
  const project = join(root, 'project');
  await mkdir(project);
  const api = createEnterpriseExecution({ consumer: root, sourceConsumer: root, project, catalog: async () => null,
    readPolicy: async () => ({ status: 'ready', text: state.text ?? JSON.stringify({ entries: state.entries ?? state.files.map(entryFor) }), source, selection: { files: state.files } }) });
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

test('two policies that differ only in what members may leave out have different effective identities', () => {
  const selection = files => effectiveOf({ organization: 'o', catalogPin: {}, items: [], clients: [], itemClients: {}, files }).sha256;
  const { allowRemoval, ...kept } = checklist;
  assert.notEqual(selection([checklist]), selection([kept]));
  assert.equal(selection([{ ...kept, allowRemoval: false }]), selection([kept]), 'an earlier policy keeps its identity');
});

test('only a short list of distinct names is read as files to leave out', () => {
  assert.deepEqual(readLeaveOut(undefined), []);
  assert.deepEqual(readLeaveOut(['a.md']), ['a.md']);
  for (const value of [null, 'a.md', {}, [1], ['a.md', 'a.md'], ['x'.repeat(81)], Array.from({ length: 17 }, (_, at) => at + '.md')]) assert.equal(readLeaveOut(value), null);
});

test('recovery Remove cannot use a single CLI permit when another rule requires the same supporting file', async t => {
  const { state, api, project } = await fixture(t, { installed: [{ managementId: checklistId, installState: 'interrupted', clis: [],
    change: { identity: 'sha256:' + checklist.name }, members: [{}] }] });
  state.entries = [entryFor(checklist), entryFor({ ...checklist, clients: ['claude-code'], obligation: 'required' })];
  const result = await api.prepare({ items: [], files: [], operation: 'remove', managementId: checklistId,
    client: 'codex', binding: project, source, session }, {});
  assert.equal(result.code, 'AUTHORITY_DENIED', JSON.stringify(result));
  assert.equal(result.id, undefined);
  assert.deepEqual(state.calls, []);

  state.entries.pop();
  state.files = state.files.filter(file => file.name !== checklist.name);
  const unknown = await api.prepare({ items: [], files: [], operation: 'remove', managementId: checklistId,
    client: 'codex', binding: project, source, session }, {});
  assert.equal(unknown.code, 'AUTHORITY_DENIED');
  assert.deepEqual(state.calls, []);

  state.files.push(checklist);
  await api.prepare({ items: [], files: [], operation: 'remove', managementId: checklistId,
    client: 'codex', binding: project, source, session }, {});
  assert.deepEqual(state.removalRequest.request.removals, [{ managementId: checklistId }]);
});

test('the set and its group come from the policy for this client', async t => {
  const { state, prepare } = await fixture(t);
  const result = await prepare([]);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.requests[0].groups, [{ id: groupOf('codex'), members: [guideId, checklistId] }]);
  assert.deepEqual(state.requests[0].changes.map(change => [change.managementId, change.inputs.text, change.requires]),
    [[guideId, 'Guide\n', []], [checklistId, 'Checklist\n', []]]);
  assert.deepEqual(result.groups.map(group => [group.id, group.members.map(row => row.name), group.leftOut]), [[groupOf('codex'), ['guide.md', 'checklist.md'], []]]);
  assert.equal('groupNote' in result, false);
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
  assert.deepEqual(state.requests[0].groups, [{ id: groupOf('codex'), members: [guideId] }]);
  assert.deepEqual(result.groups[0].leftOut, [{ name: 'checklist.md', managementId: checklistId, clients: ['codex'], group: groupOf('codex'), installed: true, onDisk: false }]);
  assert.deepEqual(await readdir(project), []);
  assert.equal((await api.apply({ id: result.id, reviewDigest: 'other', session, confirmed: true })).status, 'unavailable');
  assert.equal((await api.apply({ id: result.id, reviewDigest: 'digest', session, confirmed: true })).status, 'applied');
  assert.deepEqual(state.applied, { project }, 'the held handle is the group review, not the removal that was asked for');
});

test('a policy changed after the review leaves the project as it is', async t => {
  const { state, api, project, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  state.steps = () => [write(guideId), removed(checklistId)];
  const result = await prepare(['checklist.md']);
  state.text = JSON.stringify({ entries: state.files.map(entryFor), revision: 2 });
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
    [[], [write(guideId), removed(checklistId)], /did not leave out/], [['checklist.md'], [removed(guideId), removed(checklistId)], /no file of it can be left out/],
    [[], [write(guideId), write(checklistId), write('someone-else')], /did not leave out/], [['checklist.md'], [write(guideId)], /Nothing you can do here leaves it out/]]) {
    state.steps = () => steps;
    const result = await prepare(leaveOut);
    assert.match(result.reason ?? '', reason, JSON.stringify(result));
    assert.equal(result.id, undefined);
    assert.equal((await api.apply({ id: undefined, reviewDigest: 'digest', session, confirmed: true })).status, 'unavailable');
  }
  assert.ok(!state.calls.includes('apply'));
  assert.equal(groupReviewProblem({ steps: [write(guideId), removed(checklistId)] }, { kept: [guide], leftOut: [{ managementId: checklistId, installed: true }] }), null);
});

test('a file an earlier policy placed is never removed by restating the set, and no group is shown that was not stated', async t => {
  const earlier = fileManagementId('earlier.md');
  const { state, api, prepare } = await fixture(t, { installed: [guideId, earlier] });
  state.steps = request => [...request.changes.map(change => write(change.managementId)), ...(request.groups ? [removed(earlier)] : [])];
  const result = await prepare([]);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.requests.map(request => 'groups' in request), [true, false], 'the same files are asked for again with every group left as it is');
  assert.equal('groups' in result, false);
  assert.match(result.groupNote, /not stated to Core, so nothing is removed/);
  assert.equal((await api.apply({ id: result.id, reviewDigest: 'digest', session, confirmed: true })).status, 'applied');
  state.installed = [guideId, checklistId, earlier];
  state.steps = request => [write(guideId), removed(checklistId), ...(request.groups ? [removed(earlier)] : [])];
  const refused = await prepare(['checklist.md']);
  assert.match(refused.reason, /Ask your organization to list that file for this CLI again/);
  assert.deepEqual([refused.id, 'groups' in refused], [undefined, false]);
  state.list = 'unavailable';
  assert.match((await prepare([])).reason, /could not read/);
});

test('a claim Core shows no content for counts as installed: it is never released unseen', async t => {
  for (const claim of [{ change: undefined, members: [] }, { change: { identity: 'sha256:x' }, members: [] }, { change: undefined, members: [{}] }]) {
    const { state, prepare } = await fixture(t, { installed: [guideId, checklistId, { managementId: fileManagementId('other.md'), ...claim }] });
    const result = await prepare([]);
    assert.equal('groups' in state.requests[0], false, 'a set that would release it is not stated');
    assert.equal('groups' in result, false);
    assert.equal((await prepare(['checklist.md'])).id, undefined);
  }
  const { state, prepare } = await fixture(t, { installed: [guideId, { managementId: checklistId, members: [] }] });
  assert.match((await prepare(['checklist.md'])).reason, /nothing to leave out/);
  assert.deepEqual(state.calls, []);
});

test('one rule about a name decides for every CLI, whichever CLI asks', async t => {
  const both = (first, second) => [{ ...checklist, clients: ['claude-code'], ...first }, { ...checklist, clients: ['codex'], ...second }, { ...guide, clients: ['claude-code', 'codex'] }];
  for (const [label, rule] of [['required', { obligation: 'required', allowRemoval: undefined }], ['permitted without removal', { allowRemoval: undefined }], ['prohibited', { obligation: 'prohibited', allowRemoval: undefined }],
    ['required with removal', { obligation: 'required' }], ['another letter case', { name: 'CheckList.md', allowRemoval: undefined }]]) {
    for (const files of [both(rule, {}), both({}, rule)]) {
      const { state, prepare } = await fixture(t, { files, installed: [guideId, checklistId] });
      // The selection lists what Core admits. The document is what decides, also when the two disagree.
      for (const listed of [files, files.map(file => ({ ...file, ...(file.name === 'checklist.md' && { allowRemoval: true }) }))]) {
        state.files = listed;
        state.entries = files.map(entryFor);
        for (const client of ['claude-code', 'codex']) {
          const result = await prepare(['checklist.md'], { client });
          assert.equal(result.code, 'AUTHORITY_DENIED', [label, client].join(' '));
          assert.equal(result.id, undefined);
        }
      }
      assert.deepEqual(state.calls, [], label);
    }
  }
  const { state, prepare } = await fixture(t, { files: both({}, {}), installed: [guideId, checklistId] });
  state.entries = [...state.files.map(entryFor), { obligation: 'prohibited', scopes: ['user'], repositories: ['github.com/o/other'], change: { identity: 'sha256:checklist.md' } }];
  assert.equal((await prepare(['checklist.md'])).code, 'AUTHORITY_DENIED', 'an entry that names only the change counts');
  state.entries = [...state.files.map(entryFor), { obligation: 'permitted', change: { identity: 'sha256:y' }, inputs: { name: { choices: ['x.md', 'CHECKLIST.md'] } } }];
  assert.equal((await prepare(['checklist.md'])).code, 'AUTHORITY_DENIED', 'an entry that offers the name counts');
  state.entries = undefined;
  state.steps = () => [write(guideId), removed(checklistId)];
  assert.equal((await prepare(['checklist.md'])).status, 'ready', 'every rule permits it');
});

test('an entry that names no file and could be about another letter case allows no leave-out, and the personal entry does', async t => {
  const { state, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  const personal = { obligation: 'permitted', change: { identity: 'sha256:personal' }, inputs: { name: { allowDeclared: true }, text: { allowDeclared: true } } };
  for (const entry of [{ inputs: undefined }, { inputs: { name: { allowDeclared: true } } }, { inputs: { name: { choices: [] } } }, { inputs: { name: { choices: [1] } } }, { obligation: 'prohibited' }]) {
    state.entries = [...state.files.map(entryFor), personal, { obligation: 'required', change: { identity: 'sha256:CHECKLIST.md' }, ...entry }];
    assert.equal((await prepare(['checklist.md'])).code, 'AUTHORITY_DENIED', JSON.stringify(entry));
  }
  assert.deepEqual(state.calls, []);
  state.steps = () => [write(guideId), removed(checklistId)];
  state.entries = [...state.files.map(entryFor), personal, { obligation: 'permitted', content: { item: 'a.skill.b', framework: 'a' } }];
  assert.equal((await prepare(['checklist.md'])).status, 'ready', 'a policy as the Admin publishes it, with its personal entry');
  assert.equal(await removalPermitted({ deriveChangeIdentity: async () => ({ status: 'invalid' }) }, { entries: state.entries }, 'checklist.md', { changeFor: () => ({}), personal: {} }), false);
});

test('a removal is recognized by its effect, and a denial that carries a handle holds nothing', async t => {
  const { state, api, project, prepare } = await fixture(t, { installed: [guideId, checklistId] });
  state.steps = () => [write(guideId), { ...write(checklistId), effect: 'remove-file' }];
  const disguised = await prepare([]);
  assert.match(disguised.reason, /removes a file you did not leave out/);
  assert.equal(disguised.id, undefined);
  state.steps = request => request.changes.map(change => write(change.managementId));
  for (const answer of [{ status: 'ok' }, { status: 'ready' }, { status: 'partial' }, { status: 'ok', entries: [{ status: 'partial' }] }]) {
    state.answer = { ...answer, code: 'AUTHORITY_DENIED', reason: 'Core denies this.' };
    const result = await prepare([]);
    assert.deepEqual([result.status, result.code, result.id], ['blocked', 'AUTHORITY_DENIED', undefined], JSON.stringify(answer));
    assert.match(result.reason, /Core denies this/);
    assert.equal((await api.apply({ id: result.id, reviewDigest: 'digest', session, confirmed: true, allowPartial: true })).status, 'unavailable');
  }
  assert.ok(!state.calls.includes('apply'));
  assert.deepEqual(await readdir(project), []);
});

test('no two lists of CLIs share a group id, and every id is one Core accepts', () => {
  assert.notEqual(groupIdOf(['a.b', 'c']), groupIdOf(['a', 'b.c']));
  assert.notEqual(groupIdOf(['a-b']), groupIdOf(['a', 'b']));
  assert.equal(new Set([[], [''], ['a'], ['a', 'a'], ['a,b'], ['a', 'b'], ['a","b']].map(groupIdOf)).size, 7);
  assert.match(groupIdOf(Array.from({ length: 64 }, (_, at) => 'client-' + at)), /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
});

test('files for one CLI are a set of their own and another CLI cannot drop them', async t => {
  const shared = { ...checklist, clients: ['claude-code', 'codex'] }, ours = { ...guide, allowRemoval: true }, theirs = other;
  const { state, prepare } = await fixture(t, { files: [shared, ours, theirs], installed: [guideId, checklistId, fileManagementId('other.md')] });
  state.steps = request => [...request.changes.map(change => write(change.managementId)), removed(guideId)];
  const result = await prepare(['guide.md']);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.requests[0].groups, [{ id: groupOf('claude-code.codex'), members: [checklistId] }, { id: groupOf('codex'), members: [] }]);
  assert.ok(!JSON.stringify(state.requests[0]).includes(fileManagementId('other.md')), 'the other CLI\u2019s file is neither restated nor dropped');
  assert.deepEqual(result.groups.map(group => [group.id, group.members.length, group.leftOut.map(row => row.name)]), [[groupOf('claude-code.codex'), 1, []], [groupOf('codex'), 0, ['guide.md']]]);
});

test('a file that is not installed is left out without a removal', async t => {
  const { state, project, prepare } = await fixture(t, { installed: [guideId] });
  const result = await prepare(['checklist.md']);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(state.calls, ['prepare']);
  assert.deepEqual(state.requests[0].groups[0].members, [guideId]);
  assert.deepEqual([result.groups[0].leftOut[0].installed, result.groups[0].leftOut[0].onDisk], [false, false]);
  await mkdir(join(project, 'workbench-organization'));
  await writeFile(join(project, 'workbench-organization/checklist.md'), 'mine');
  assert.equal((await prepare(['checklist.md'])).groups[0].leftOut[0].onDisk, true, 'a file that is there but not Core\u2019s is named as such');
});
