import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportSource } from '../service/repository-scan.mjs';

test('a Git Scan report preserves the requested ref and Scan’s resolved commit and item', () => {
  const commit = 'a'.repeat(40);
  const reported = { type: 'git', repo: 'https://github.com/example/repo', commit, item: 'skills/example' };
  assert.deepEqual(reportSource(reported, { type: 'git', ref: 'release-1' }), { ...reported, ref: 'release-1' });
  assert.deepEqual(reportSource(reported, { type: 'git' }), reported);
  assert.deepEqual(reportSource({ type: 'folder', path: '/private', item: '.' }, { type: 'folder' }), { type: 'folder', item: '.' });
});
