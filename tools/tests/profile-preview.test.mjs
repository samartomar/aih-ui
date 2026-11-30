import assert from 'node:assert/strict';
import { test } from 'node:test';

// The smallest page elements the outcome reads back.
globalThis.document = { createElement: () => ({ textContent: '', children: [], append(...rows) { this.children.push(...rows); } }) };
const { previewOutcome } = await import('../../src/approved/profile-preview.js');
const name = { kind: 'name', item: 'a.skill.one', name: 'other:two' };
const path = { kind: 'path', item: 'a.skill.one', path: '../shared/notes.md' };

const cases = [
  ['names alone do not stop a plan', { status: 'ok', references: [name] }, [/^Preview only\. Nothing was written\./, /reviewed project change/], /other:two|incomplete|Cause/],
  ['a path outside the item is the cause', { status: 'incomplete', references: [name, path] }, [/Cause: a\.skill\.one · file outside its bundle · \.\.\/shared\/notes\.md\./], /other:two/],
  ['a missing item is the cause', { status: 'incomplete', missing: [{ item: 'a.skill.two', reason: 'dependency' }] }, [/Cause: a\.skill\.two · dependency\./], /names/],
  ['an item without a placement is the cause', { status: 'incomplete', unavailable: [{ item: 'a.rule.x', reason: 'no-path-scope', detail: 'no scope' }], references: [name] },
    [/Cause: a\.rule\.x · no-path-scope · no scope\./], /other:two/],
  ['a clash is the cause', { status: 'incomplete', clashes: [{ path: 'AGENTS.md', reason: 'two-writers', items: ['a', 'b'] }] }, [/Cause: Clash · AGENTS\.md · two-writers · a and b\./], /names/],
  ['an incomplete plan without a cause says so', { status: 'incomplete', references: [name] }, [/Catalog reported no cause/], /other:two/],
  ['a refusal keeps its own reason', { status: 'unavailable', reason: 'No allowed member to plan.' }, [/Preview only\. No allowed member to plan\. Nothing was written\./], /Cause/],
  ['an answer without a reason', {}, [/Preview only\. The preview is unavailable\. Nothing was written\./], /Cause/],
];
for (const [title, result, expected, absent] of cases) {
  test(title, () => {
    const text = previewOutcome(result);
    for (const pattern of expected) assert.match(text, pattern);
    assert.doesNotMatch(text, absent);
    assert.doesNotMatch(text, /undefined|null|\[object/);
  });
}
