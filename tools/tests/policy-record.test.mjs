import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkedRules, narrowedRule, ruleEntryId, ruleProblems } from '../server/policy-rules.mjs';
import { buildPackage, buildRecord, checkedReview, compareEvidence, compareRevisions, parseRecord, readPackage, readRecord } from '../server/policy-record.mjs';
import { projectRepository } from '../server/project-repository.mjs';

const item = 'a'.repeat(64) + '/framework.skill.one';
const note = { id: 'n1', item, summarySha256: 'b'.repeat(64), scanKey: 'git-sha1:' + 'c'.repeat(40), revision: 1, finding: 'rule · file', owner: 'Org', reviewer: 'First Reviewer',
  reason: 'Checked', disposition: 'false-alarm', recordedAt: '2026-11-29T00:00:00Z' };
const policyText = JSON.stringify({ schema: 'urn:aihq:core:organization:0.1.0', id: 'org', entries: [] });
const selection = { organization: 'Org', clients: ['codex'], items: [item], versions: { core: '1', catalog: '1', scan: '1' }, files: [{ name: 'a.md', text: 'private text', allowUpdates: false }],
  policyAuthoring: { rules: [{ kind: 'item', subject: item, obligation: 'required', clients: ['codex'] }], mcp: 'inherit' } };
const record = (changes = {}) => buildRecord({ policyText, policyPath: '.aih/organization.json', repository: 'test-org/policies', selection, review: checkedReview({ accountable: ' Robin ', label: 'R1', notes: [note] }),
  identity: { login: 'owner', id: 1 }, catalog: { repository: 'https://example.invalid/catalog', commit: 'd'.repeat(40) }, sources: [{ framework: 'framework', sha256: 'a'.repeat(64), pins: [] }],
  evidence: [{ item, status: 'read', scanKey: note.scanKey, revision: 1, summarySha256: 'b'.repeat(64) }], ...changes });

test('rules keep their selectors, refuse unknown ones and have distinct identifiers', () => {
  const rule = { kind: 'item', subject: item, obligation: 'prohibited', clients: ['codex'], repositories: ['github.com/a/b'] };
  assert.deepEqual(checkedRules([rule, { ...rule, obligation: 'required' }]).length, 2);
  for (const bad of [{ ...rule, obligation: 'allowed' }, { ...rule, scopes: ['global'] }, { ...rule, repositories: ['https://github.com/a/b'] }, { ...rule, repositories: ['github.com/../b'] }, { ...rule, clients: [] }]) {
    assert.equal(checkedRules([bad]), null);
  }
  assert.equal(checkedRules([rule, { ...rule }]), null, 'Identical rules are refused rather than merged.');
  const plain = { kind: 'item', subject: item, obligation: 'permitted' };
  assert.notEqual(ruleEntryId([plain, rule], plain), ruleEntryId([plain, rule], rule));
  assert.equal(ruleEntryId([plain], plain), ruleEntryId([{ ...plain, obligation: 'prohibited' }], { ...plain, obligation: 'prohibited' }));
  assert.deepEqual([narrowedRule(plain), narrowedRule(rule)], [false, true]);
});

test('a Core problem carries the entries it names', () => {
  const entries = [{ id: 'a', obligation: 'required', content: { item: 'x' } }, { id: 'b', obligation: 'prohibited', content: { item: 'x' } }];
  const [problem] = ruleProblems([{ path: '/entries/1', reason: 'obligation-contradiction', message: 'Entries `a` and `b` both require and prohibit.' }], { entries });
  assert.deepEqual(problem.entries.map(entry => [entry.id, entry.obligation]), [['a', 'required'], ['b', 'prohibited']]);
});

test('a record binds the exact policy bytes and holds no shared file text', () => {
  const value = record(), bytes = Buffer.from(JSON.stringify(value));
  assert.equal(value.organization.accountable.name, 'Robin');
  assert.equal(bytes.includes('private text'), false);
  assert.equal(parseRecord(bytes, policyText).status, 'matches-policy');
  assert.equal(parseRecord(bytes, policyText + ' ').status, 'policy-changed');
  assert.equal(parseRecord(Buffer.from('{}'), policyText).status, 'invalid');
  assert.equal(readRecord({ ...value, selection: { ...value.selection, versions: { other: '1' } } }), null);
  assert.equal(checkedReview({ accountable: '', notes: [] }), null);
  assert.equal(checkedReview({ accountable: 'Robin', notes: [{ ...note, reviewer: '' }] }), null);
});

test('a package refuses changed bytes and compares evidence one by one', () => {
  const value = buildPackage({ policyText, recordText: JSON.stringify(record()), selection: { organization: 'org', items: [item], clients: ['codex'] } });
  assert.equal(readPackage(value).record.organization.id, 'org');
  assert.equal(readPackage({ ...value, policy: value.policy + ' ' }), null);
  assert.equal(readPackage({ ...value, record: value.record.replace('Robin', 'Casey') }), null);
  const recorded = value.evidence.map(row => ({ ...row, status: 'read' }));
  assert.equal(compareEvidence(recorded, [{ item, status: 'read', summarySha256: 'b'.repeat(64) }])[0].status, 'same');
  assert.equal(compareEvidence(recorded, [{ item, status: 'read', summarySha256: 'e'.repeat(64) }])[0].status, 'changed');
  assert.equal(compareEvidence(recorded, [{ item, status: 'missing' }])[0].status, 'unavailable');
  assert.equal(compareEvidence(recorded, [])[0].status, 'unavailable');
});

test('two revisions compare reviewers, evidence and people', () => {
  const before = { commit: '1', publisher: { login: 'one' }, policy: { entries: [] }, record: record() };
  const after = { commit: '2', publisher: { login: 'two' }, policy: { entries: [{ id: 'x' }] }, record: record({ review: checkedReview({ accountable: 'Casey', notes: [{ ...note, id: 'n2', reviewer: 'Second Reviewer' }] }), evidence: [{ item, status: 'read', summarySha256: 'e'.repeat(64) }] }) };
  const change = compareRevisions(before, after);
  assert.deepEqual([change.reviewers.added, change.reviewers.removed], [[{ name: 'Second Reviewer' }], [{ name: 'First Reviewer' }]]);
  assert.equal(change.evidence.changed.length, 1);
  assert.deepEqual(change.accountable, ['Robin', 'Casey']);
  assert.deepEqual(change.entries.added.map(entry => entry.id), ['x']);
  assert.equal(compareRevisions({ commit: '1', policy: null, record: null, publisher: {} }, after).reviewers.added.length, 1);
});

test('the host declares the project repository', () => {
  assert.equal(projectRepository({}), undefined);
  assert.equal(projectRepository({ AIH_WORKBENCH_PROJECT_REPOSITORY: 'github.com/a/b' }), 'github.com/a/b');
  assert.throws(() => projectRepository({ AIH_WORKBENCH_PROJECT_REPOSITORY: 'https://github.com/a/b' }));
});
