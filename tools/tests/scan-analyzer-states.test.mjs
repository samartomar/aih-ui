import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageNote, notRunNotice, producerFacts, toolOutcome } from '../../src/approved/scan-trust.js';

const ran = { tool: 'skillspector', version: '2.13.7', mode: 'static', result: 'pass', counts: {} };
const missing = { tool: 'skillspector', version: '2.13.7', mode: 'static', result: 'not-run', reason: 'unavailable', counts: {} };
const timedOut = { ...missing, reason: 'timeout' };
const failed = { ...missing, reason: 'failed' };

test('a version is shown as read only for an analyzer that ran; for one that did not run it is labelled expected', () => {
  assert.deepEqual(producerFacts(ran), ['Static', '2.13.7']);
  for (const report of [missing, timedOut, failed]) {
    assert.deepEqual(producerFacts(report), ['Static', 'expected 2.13.7']);
    assert.ok(!producerFacts(report).includes('2.13.7'));
  }
});

test('missing tool, timeout and failure each have their own words, and none reads as a result', () => {
  const words = [missing, timedOut, failed].map(toolOutcome);
  assert.equal(new Set(words).size, 3);
  assert.deepEqual(words, ['Not run · the analyzer is missing or is not the supported release', 'Not run · timed out', 'Not run · failed']);
  assert.equal(toolOutcome(ran), 'pass');
});

test('the status line says when coverage is not complete', () => {
  assert.equal(coverageNote({ results: [{ status: 'assessed', coverage: 'complete' }], rollup: { coverage: 'complete' } }), null);
  assert.equal(coverageNote({ results: [{ status: 'assessed', coverage: 'partial', reason: 'timeout' }], rollup: { coverage: 'partial', reason: 'timeout' } }), 'coverage partial (timeout)');
  assert.equal(coverageNote({ results: [{ status: 'assessed', coverage: 'partial', reason: 'unavailable' }] }), 'coverage partial (unavailable)');
  assert.equal(coverageNote({ results: [{ status: 'refused' }] }), null);
});

test('a note about what an analyzer attempted is qualified by the analyzer rows when one did not run', () => {
  assert.equal(notRunNotice([ran]), null);
  assert.match(notRunNotice([ran, missing]), /skillspector · Not run · the analyzer is missing or is not the supported release/);
});
