import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApprovedPersonal } from '../server/approved-personal.mjs';
import { createEnterpriseExecution } from '../server/enterprise-core-execution.mjs';

// A stand-in consumer publishes the same public entry points. Its Core counts applications and writes only when asked to apply.
async function consumer(root) {
  const write = async (name, exports) => {
    const folder = join(root, 'node_modules', '@aihq', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '1.0.0', type: 'module',
      exports: Object.fromEntries(Object.keys(exports).map(key => [key, './' + (key.slice(2).replace('/', '-') || 'index') + '.mjs'])) }));
    for (const [key, text] of Object.entries(exports)) await writeFile(join(folder, (key.slice(2).replace('/', '-') || 'index') + '.mjs'), text);
  };
  await write('core', {
    '.': `import { writeFile } from 'node:fs/promises';
      export const calls = globalThis.__applyCalls ??= [];
      export const prepare = async request => ({ status: 'ok', handle: { scope: request.scope, project: request.target.project },
        review: { request: 'plan', scope: request.scope, reviewDigest: 'digest-' + request.scope, steps: [{ step: 0, op: 'write', managementId: 'a', sentence: '', cantPromise: null, effect: 'create-file', root: 'project', path: 'a.md' }], conflicts: [] }, entries: [] });
      export const apply = async handle => { calls.push(handle.scope); await writeFile(handle.project + '/applied.txt', handle.scope);
        return { completion: 'complete', runId: 'run' }; };
      export const checkFiles = async () => ({ fileState: 'match' });
      export const list = async () => ({ status: 'ok', observation: 'complete', entries: [] });
      export const resolveStateLocation = () => ({ status: 'ok', root: ${JSON.stringify(join(root, 'state'))} });`,
    './contracts': `export const stateLocation = { root: { base: 'userHome', segments: ['.state'] } };`,
    './harness': `export const selectTool = id => ({ status: 'ok', tool: { id, surface: 'cli' } });`,
  });
  await write('catalog', { './reader': 'export const readRecipe = () => {}, planRecipe = () => {}, renderStep = () => {};' });
}

const session = '0'.repeat(36);
const policySource = { repository: 'o/r', baseBranch: 'main', path: 'p', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40) };
for (const mode of ['personal', 'enterprise']) {
  test(`${mode}: a user-scope review is shown without an id, so nothing can apply it`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'aih-scope-apply-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await consumer(root);
    const project = join(root, 'project');
    await mkdir(project);
    globalThis.__applyCalls = globalThis.__applyCalls ?? [];
    globalThis.__applyCalls.length = 0;
    const catalog = async () => ({ authored: [], prepareSelection: (items, client, cell, upstream, scope) => ({ response: { plan: {} },
      requestParts: { plan: { status: 'ok', plan: [{ op: 'merge', root: scope, item: 'one' }] }, contents: [], profiles: [], files: [] } }) });
    const options = { consumer: root, catalog, sourceConsumer: root, project };
    const api = mode === 'personal' ? createApprovedPersonal(options)
      : createEnterpriseExecution({ ...options, readPolicy: async () => ({ status: 'ready', text: '{}', source: policySource }) });
    const request = { items: [{}], files: [], client: 'codex', binding: project, source: policySource, session };
    const user = await api.prepare({ ...request, scope: 'user' });
    assert.equal(user.status, 'review-only', JSON.stringify(user));
    assert.equal(user.code, 'USER_SCOPE_REVIEW_ONLY');
    assert.equal(user.id, undefined);
    assert.equal(user.affected.scope, 'user', 'the review still names what it would affect');
    const approval = { id: user.id, reviewDigest: user.review.reviewDigest, session, confirmed: true };
    assert.equal((await api.apply(approval)).status, 'unavailable');
    assert.deepEqual(globalThis.__applyCalls, []);
    assert.deepEqual(await readdir(project), []);
    // The same request at project scope does apply, so the refusal above is about scope.
    const local = await api.prepare({ ...request, scope: 'project' });
    const applied = await api.apply({ ...approval, id: local.id, reviewDigest: local.review.reviewDigest });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.deepEqual(globalThis.__applyCalls, ['project']);
    assert.deepEqual(await readdir(project), ['applied.txt']);
  });
}

test('only the routes that can receive recipe documents accept a large body', async t => {
  const { createApprovedAdapter } = await import('../server/approved.mjs');
  const root = await mkdtemp(join(tmpdir(), 'aih-body-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'service'), { recursive: true });
  await writeFile(join(root, 'service', 'core-service.mjs'), `process.stdout.write(JSON.stringify({ ok: true, state: 'read-only', items: [], frameworks: [], problems: [] }));`);
  const adapter = await createApprovedAdapter(root, { summary: { packages: [] }, project: root });
  const server = createServer((request, response) => adapter.handle(request, response, new URL(request.url, 'http://x').pathname));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = async (path, bytes) => (await fetch(origin + path, { method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(bytes) }),
    headers: { origin, 'content-type': 'application/json', 'x-aih-client': session } })).status;
  assert.notEqual(await post('/api/approved-personal-prepare', 100_000), 413);
  assert.equal(await post('/api/approved-personal-prepare', 1_100_000), 413);
  assert.notEqual(await post('/api/approved-personal-plan', 100_000), 413);
  for (const path of ['personal-render-check', 'personal-apply', 'personal-cancel', 'personal-observe-native', 'batch-prepare', 'batch-apply', 'batch-cancel']) {
    assert.equal(await post('/api/approved-' + path, 100_000), 413, path);
  }
});
