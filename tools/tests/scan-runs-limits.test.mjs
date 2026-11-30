import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScanRuns } from '../server/scan-runs.mjs';
import { accessOf } from '../server/api-access.mjs';

const RUN = '11111111-2222-4333-8444-555555555555';

/** A stand-in for the Scan host: it logs each request it receives and answers like the real one, without any package. */
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aih-scan-runs-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const consumer = join(root, 'consumer');
  await mkdir(join(consumer, 'service'), { recursive: true });
  const log = join(root, 'requests.jsonl');
  await writeFile(join(consumer, 'service', 'core-service.mjs'), `
import { appendFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks));
appendFileSync(process.env.FAKE_LOG, JSON.stringify(request) + '\\n');
if (process.env.FAKE_HANG && request.op === 'repositoryScan') await new Promise(resolve => setTimeout(resolve, 60000));
if (request.op === 'scanRetainedMany') process.stdout.write(JSON.stringify({ ok: true, status: 'read', runs: request.outDirs.map(outDir => ({ outDir, keys: [], problems: [] })) }));
else if (request.op === 'scanRetained') process.stdout.write(JSON.stringify({ ok: true, status: 'read', keys: [], problems: [], results: [] }));
else process.stdout.write(JSON.stringify({ ok: true, status: 'ok', results: [], mode: request.mode, origin: 'local', aiConsent: request.aiConsent }));
`);
  const project = join(root, 'project'), elsewhere = join(root, 'elsewhere');
  await mkdir(project); await mkdir(elsewhere);
  const state = join(root, 'state');
  await mkdir(state);
  const runs = createScanRuns({ consumerDir: consumer, stateDirectory: state, env: { FAKE_LOG: log, ...(options.env ?? {}) }, project, ...options.runs });
  const requests = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { root, project: await realpath(project), elsewhere: await realpath(elsewhere), state, runs, requests };
}

const enabled = { aiEnabled: () => true, aiProvider: () => 'openai' };

test('AI mode is refused unless the operator switched it on, whatever the browser says', async t => {
  const host = await fixture(t);
  const answer = await host.runs.run({ folder: host.project, mode: 'ai', aiConsent: true });
  assert.equal(answer.status, 'refused');
  assert.match(answer.reason, /AIH_APPROVED_SCAN_AI/);
  assert.deepEqual(await host.requests(), [], 'the Scan host was never started');
  const offer = await host.runs.consentOffer({ folder: host.project });
  assert.equal(offer.status, 'refused');
});

test('consent binds to the targets and provider the host listed, and is used once', async t => {
  const host = await fixture(t, { runs: enabled });
  const bare = await host.runs.run({ folder: host.project, mode: 'ai', aiConsent: true });
  assert.equal(bare.status, 'refused', 'a browser boolean is not consent');
  assert.deepEqual(await host.requests(), []);
  const offer = await host.runs.consentOffer({ folder: host.project });
  assert.equal(offer.status, 'ready');
  assert.equal(offer.provider, 'openai');
  assert.deepEqual(offer.targets, [{ type: 'folder', path: host.project }]);
  const other = await host.runs.run({ folder: host.elsewhere, mode: 'ai', aiConsent: offer.token });
  assert.equal(other.status, 'refused', 'another folder than the one shown');
  assert.match(other.reason, /changed|Review/);
  const fresh = await host.runs.consentOffer({ folder: host.project });
  const answer = await host.runs.run({ folder: host.project, mode: 'ai', aiConsent: fresh.token });
  assert.equal(answer.status, 'ok');
  assert.deepEqual((await host.requests()).map(row => [row.op, row.mode, row.aiConsent]), [['repositoryScan', 'ai', true]]);
  const again = await host.runs.run({ folder: host.project, mode: 'ai', aiConsent: fresh.token });
  assert.equal(again.status, 'refused', 'the token is spent');
});

test('a provider that changes after confirmation voids the consent', async t => {
  let provider = 'openai';
  const host = await fixture(t, { runs: { aiEnabled: () => true, aiProvider: () => provider } });
  const offer = await host.runs.consentOffer({ folder: host.project });
  provider = 'other';
  const answer = await host.runs.run({ folder: host.project, mode: 'ai', aiConsent: offer.token });
  assert.equal(answer.status, 'refused');
});

test('on a managed host AI analysis reads only the configured project', async t => {
  const host = await fixture(t, { runs: { ...enabled, managed: true } });
  const outside = await host.runs.consentOffer({ folder: host.elsewhere });
  assert.equal(outside.status, 'refused');
  assert.match(outside.reason, /configured project/);
  assert.equal((await host.runs.consentOffer({ targets: [{ type: 'folder', path: host.project }, { type: 'folder', path: host.elsewhere }] })).status, 'refused');
  assert.equal((await host.runs.consentOffer({ folder: host.project })).status, 'ready');
  const noProject = await fixture(t, { runs: { ...enabled, managed: true, project: undefined } });
  assert.equal((await noProject.runs.consentOffer({ folder: noProject.project })).status, 'refused');
});

test('two requests naming the same run id never share one', async t => {
  const host = await fixture(t);
  const [a, b] = await Promise.all([host.runs.run({ runId: RUN, folder: host.project }), host.runs.run({ runId: RUN, folder: host.project })]);
  assert.notEqual(a.runId, b.runId);
});

test('a Scan host that never answers is stopped', { timeout: 20000 }, async t => {
  const host = await fixture(t, { env: { FAKE_HANG: '1' }, runs: { limitMs: 600 } });
  const started = Date.now();
  const answer = await host.runs.run({ folder: host.project });
  assert.equal(answer.status, 'refused');
  assert.match(answer.reason, /in time/);
  assert.ok(Date.now() - started < 15000);
});

async function serve(runs) {
  const server = createServer((request, response) => runs.handle(request, response, new URL(request.url, 'http://x').pathname).then(done => { if (!done) response.writeHead(404).end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    const call = httpRequest({ host: '127.0.0.1', port, path, headers: { host: '127.0.0.1:' + port, ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    call.on('error', reject);
    call.end();
  });
  return { get, close: () => server.closeAllConnections() ?? server.close() };
}

test('listing the retained runs starts one process, and only a same-origin page may ask', async t => {
  const host = await fixture(t);
  for (const id of [RUN, RUN.replace(/5$/, '6'), RUN.replace(/5$/, '7')]) await mkdir(join(host.state, 'scan-output', id), { recursive: true });
  const server = await serve(host.runs);
  t.after(server.close);
  const siteMate = await server.get('/api/scan-output', { 'sec-fetch-site': 'same-site' });
  assert.equal(siteMate.status, 403);
  assert.equal((await server.get('/api/scan-output', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.deepEqual(await host.requests(), [], 'a refused page started nothing');
  const first = await server.get('/api/scan-output', { 'sec-fetch-site': 'same-origin' });
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body).runs.length, 3);
  assert.deepEqual((await host.requests()).map(row => row.op), ['scanRetainedMany']);
  await server.get('/api/scan-output', { 'sec-fetch-site': 'same-origin' });
  assert.equal((await host.requests()).length, 1, 'an unchanged folder is answered from the last listing');
});

test('the consent offer is a member endpoint', () => {
  assert.equal(accessOf('/api/scan-ai-consent'), 'member');
});

for (const managed of [true, false]) {
  test((managed ? 'a managed' : 'a personal') + ' host runs only the request the consent offer recorded', async t => {
    const host = await fixture(t, { runs: { ...enabled, managed } });
    const outside = host.elsewhere, inside = host.project;
    // Two target fields: the consent display and the bound would read one, the Scan host the other.
    for (const attack of [{ items: [{ path: inside }], targets: [{ type: 'folder', path: outside }] }, { items: [], folder: outside },
      { folder: inside, source: { type: 'folder', path: outside } }, { folder: inside, extra: 1 }, { items: [] }, { targets: [] }]) {
      const offer = await host.runs.consentOffer(attack);
      assert.equal(offer.status, 'refused', JSON.stringify(attack));
      const answer = await host.runs.run({ ...attack, mode: 'ai', aiConsent: 'not-a-token' });
      assert.equal(answer.status, 'refused', JSON.stringify(attack));
    }
    // A token issued for the project folder cannot be spent on a request that carries more.
    const offer = await host.runs.consentOffer({ items: [{ path: inside, label: 'one', executable: ['run.sh'] }] });
    assert.equal(offer.status, 'ready');
    assert.deepEqual(offer.targets, [{ type: 'folder', path: inside, label: 'one', executable: ['run.sh'] }]);
    for (const attack of [{ items: [{ path: inside }], targets: [{ type: 'folder', path: outside }] }, { items: [], folder: outside },
      { items: [{ path: inside, label: 'one', executable: ['other.sh'] }] }, { items: [{ path: inside, label: 'two', executable: ['run.sh'] }] }]) {
      const answer = await host.runs.run({ ...attack, mode: 'ai', aiConsent: (await host.runs.consentOffer({ items: [{ path: inside, label: 'one', executable: ['run.sh'] }] })).token });
      assert.equal(answer.status, 'refused', JSON.stringify(attack));
    }
    assert.deepEqual(await host.requests(), [], 'no refused request reached the Scan host');
    // The accepted run hands Scan exactly the recorded request: one target field, with the resolved path.
    const fresh = await host.runs.consentOffer({ items: [{ path: inside, label: 'one', executable: ['run.sh'] }] });
    const answer = await host.runs.run({ items: [{ path: inside, label: 'one', executable: ['run.sh'] }], mode: 'ai', aiConsent: fresh.token });
    assert.equal(answer.status, 'ok');
    const [handed] = await host.requests();
    assert.deepEqual(Object.keys(handed).filter(key => ['folder', 'source', 'items', 'targets'].includes(key)), ['items']);
    assert.deepEqual(handed.items, [{ path: inside, label: 'one', executable: ['run.sh'] }]);
    assert.equal(handed.aiConsent, true);
  });
}

test('a static run is refused unless it names exactly one target field', async t => {
  const host = await fixture(t);
  for (const attack of [{ items: [{ path: host.project }], targets: [{ type: 'folder', path: host.elsewhere }] }, { items: [], folder: host.elsewhere }, { folder: host.project, outDir: host.elsewhere }]) {
    assert.equal((await host.runs.run(attack)).status, 'refused', JSON.stringify(attack));
  }
  assert.deepEqual(await host.requests(), []);
  assert.equal((await host.runs.run({ folder: host.project })).status, 'ok');
  assert.equal(Object.keys((await host.requests())[0]).filter(key => ['folder', 'source', 'items', 'targets'].includes(key)).join(), 'folder');
});

test('only a bounded number of scans run at once', { timeout: 30000 }, async t => {
  const host = await fixture(t, { env: { FAKE_HANG: '1' }, runs: { limitMs: 2500, maxConcurrent: 2 } });
  const first = host.runs.run({ folder: host.project }), second = host.runs.run({ folder: host.project });
  await new Promise(resolve => setTimeout(resolve, 400));
  const third = await host.runs.run({ folder: host.project });
  assert.equal(third.status, 'refused');
  assert.match(third.reason, /already running 2 scans/);
  await Promise.all([first, second]);
  assert.notEqual((await host.runs.run({ folder: host.project })).reason, third.reason, 'a finished scan frees its place');
});
