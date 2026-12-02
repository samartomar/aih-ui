import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogClaimMatches, createRecoveryRecords, folderIdentity, projectRecoveryMatches } from '../server/recovery-records.mjs';

test('an interrupted Catalog selection with no written members can be recovered for the exact run Core reports', async () => {
  const project = '/fixture-project';
  const directory = { dev: 1n, ino: 2n };
  const data = { repository: 'https://github.com/example/catalog', commit: 'a'.repeat(40) };
  const selection = { kind: 'project', mode: 'vibe', client: 'codex', identity: 'exact-plan', data };
  const id = 'fixture.skill.notes';
  const record = { folder: folderIdentity(project, directory), selection, runId: 'original-run' };
  const entry = { managementId: id, scope: 'project', items: [id], clis: ['codex'], claims: [{ cli: 'codex', project }], data,
    origin: 'chosen', catalog: '0.1.0', installState: 'interrupted', members: [], lastRun: { runId: record.runId } };
  const request = { target: { project }, plan: { data } };
  const controls = { catalog: { version: '0.1.0' } };
  const review = { origin: 'chosen', steps: [{ managementId: id, item: id, clis: ['codex'] }] };
  const records = createRecoveryRecords({ project: async () => ({ recoveries: { [id]: record } }) }, project);
  const inventory = row => ({ status: 'ready', observation: 'complete', scope: 'project', project, entries: [row] });

  assert.equal(projectRecoveryMatches(record, selection, entry, project, directory), true);
  assert.equal(await catalogClaimMatches({}, request, controls, review, entry, record), true);
  assert.deepEqual((await records.describe(inventory(entry), 'vibe')).entries[0].recovery, { canFinish: true });
  for (const lastRun of [{ runId: 'different-run' }, undefined]) {
    const other = { ...entry, lastRun };
    assert.equal(projectRecoveryMatches(record, selection, other, project, directory), false);
    assert.equal(await catalogClaimMatches({}, request, controls, review, other, record), false);
    assert.equal((await records.describe(inventory(other), 'vibe')).entries[0].recovery.canFinish, false);
  }
});
