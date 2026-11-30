import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createScanRuns } from '../server/scan-runs.mjs';
import { accessOf, permitted } from '../server/api-access.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const run = '11111111-2222-4333-8444-555555555555';
const key = 'git-sha1-' + 'a'.repeat(40);

async function host() {
  const state = await mkdtemp(join(tmpdir(), 'aih-scan-output-'));
  await mkdir(join(state, 'scan-output', run, key, 'sarif'), { recursive: true });
  const summary = Buffer.from('{"fixture":true}');
  await writeFile(join(state, 'scan-output', run, key, 'summary.json'), summary);
  await writeFile(join(state, 'secret.json'), 'outside the output folder');
  await writeFile(join(state, 'scan-output', 'secret.json'), 'beside the runs');
  const runs = createScanRuns({ consumerDir: state, stateDirectory: state });
  const server = createServer((request, response) => runs.handle(request, response, new URL(request.url, 'http://x').pathname).then(done => { if (!done) response.writeHead(404).end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: 'http://127.0.0.1:' + server.address().port, summary, close: async () => { server.close(); await rm(state, { recursive: true, force: true }); } };
}
const url = (origin, parameters) => origin + '/api/scan-output-file?' + new URLSearchParams(parameters);

test('a retained file is served only by exact run, key, name and digest', async () => {
  const fixture = await host();
  try {
    const good = await fetch(url(fixture.origin, { run, key, file: 'summary.json', sha256: sha(fixture.summary) }));
    assert.equal(good.status, 200);
    assert.deepEqual(Buffer.from(await good.arrayBuffer()), fixture.summary);
    assert.equal((await fetch(url(fixture.origin, { run, key, file: 'summary.json', sha256: '0'.repeat(64) }))).status, 409);
  } finally { await fixture.close(); }
});

test('no request can reach a path outside the configured output folder', async () => {
  const fixture = await host();
  try {
    const attempts = [
      { run, key, file: '../../../secret.json' }, { run, key, file: '..\..\..\secret.json' }, { run, key: '..', file: 'summary.json' },
      { run: '..', key, file: 'summary.json' }, { run, key: key + '/../..', file: 'summary.json' }, { run, key, file: 'sarif/../../../../secret.json' },
      { run, key, file: 'C:/Windows/win.ini' }, { run, key, file: '/etc/passwd' }, { run: run.replace(/.$/, '6'), key, file: 'summary.json' },
    ];
    for (const attempt of attempts) {
      const response = await fetch(url(fixture.origin, { ...attempt, sha256: sha(Buffer.from('outside the output folder')) }));
      assert.ok([404, 409].includes(response.status), JSON.stringify(attempt) + ' answered ' + response.status);
      assert.doesNotMatch(await response.text(), /outside the output folder|beside the runs/);
    }
    const mapping = await fetch(url(fixture.origin, { run: '../..', mapping: '1', sha256: '0'.repeat(64) }));
    assert.ok([404, 409].includes(mapping.status));
  } finally { await fixture.close(); }
});

test('a cross-origin request for retained output is refused', async () => {
  const fixture = await host();
  try {
    const response = await fetch(url(fixture.origin, { run, key, file: 'summary.json', sha256: '0'.repeat(64) }), { headers: { origin: 'https://example.invalid' } });
    assert.equal(response.status, 403);
  } finally { await fixture.close(); }
});

test('the scan and self-scan endpoints are declared with the access they need', () => {
  for (const path of ['/api/org-self-scan/start', '/api/org-self-scan/import', '/api/org-self-scan/tasks', '/api/source-association']) assert.equal(accessOf(path), 'admin', path);
  for (const path of ['/api/repository-scan-cancel', '/api/scan-output', '/api/scan-output-file', '/api/scan-advisories', '/api/scan-coverage']) {
    assert.equal(accessOf(path), 'member', path);
    assert.equal(permitted(path, 'POST', 'member'), true);
  }
  assert.equal(permitted('/api/scan-environment', 'GET', 'member'), true);
  assert.equal(permitted('/api/scan-environment', 'POST', 'member'), false);
  assert.equal(permitted('/api/org-self-scan/start', 'POST', 'member'), false);
  assert.equal(permitted('/api/source-association', 'POST', 'member'), false);
});
