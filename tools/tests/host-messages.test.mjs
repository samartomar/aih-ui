import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApi } from '../server/api.mjs';
import { createBatchAdapter } from '../server/batch.mjs';
import { createEnterpriseExecution } from '../server/enterprise-core-execution.mjs';
import { createReportAdapter } from '../server/report.mjs';
import { createSettingsStore } from '../server/settings.mjs';

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), 'aih-private-path-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function serve(t, handle) {
  const server = createServer(async (request, response) => { if (!await handle(request, response, new URL(request.url, 'http://x').pathname)) response.writeHead(404).end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return async (path, body) => {
    const response = await fetch(origin + path, body === undefined ? {} : { method: 'POST', body, headers: { origin, 'content-type': 'application/json' } });
    return { status: response.status, text: await response.text() };
  };
}
const clean = value => assert.doesNotMatch(typeof value === 'string' ? value : JSON.stringify(value), /aih-private-path-|ENOENT|EISDIR|EPERM|node_modules/);

test('the local API, batch host and report host keep system messages and local paths to themselves', async t => {
  const path = await folder(t);
  const failing = async () => { throw Object.assign(Error("ENOENT: no such file or directory, open '" + join(path, 'secret.json') + "'"), { code: 'ENOENT' }); };
  const api = await serve(t, createApi({ summary: {}, settingsPath: join(path, 'settings.json'), contractCheck: undefined, tools: failing, toolInspection: failing }));
  const tools = await api('/api/tools');
  assert.equal(tools.status, 400);
  clean(tools.text);
  assert.match((await api('/api/workbench-settings', '{')).text, /malformed JSON body|request could not be completed/);

  const previous = process.env.AIH_BATCH_FIXTURE;
  t.after(() => { if (previous === undefined) delete process.env.AIH_BATCH_FIXTURE; else process.env.AIH_BATCH_FIXTURE = previous; });
  const report = createReportAdapter(path), batch = createBatchAdapter(path);
  t.after(() => { report.close(); batch.close(); });
  const rendered = await (await serve(t, (...args) => report.handle(...args)))('/api/report-render', '{}');
  assert.equal(rendered.status, 502);
  clean(rendered.text);
  const answer = await (await serve(t, (...args) => batch.handle(...args)))('/api/batch-review', JSON.stringify({ batchId: 'batch-1' }));
  clean(answer.text);
});

test('an unreadable setup file is reported without its path', async t => {
  const path = join(await folder(t), 'settings.json');
  await mkdir(path);
  const value = createSettingsStore({ settingsPath: path }).read();
  assert.equal(value.state, 'invalid');
  clean(value.problem);
});

test('an impact check that cannot read Core keeps the local path to itself', async t => {
  const path = await folder(t), root = join(path, 'node_modules', '@aihq');
  const publish = async (name, files) => {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, 'package.json'), JSON.stringify({ name: '@aihq/' + name, version: '1.0.0', type: 'module', exports: Object.fromEntries(Object.keys(files).map(key => [key, './' + (key.slice(2) || 'index') + '.mjs'])) }));
    for (const [key, text] of Object.entries(files)) await writeFile(join(root, name, (key.slice(2) || 'index') + '.mjs'), text);
  };
  await publish('core', { '.': 'export const prepare = async () => ({}), apply = prepare;', './contracts': 'export const x = 1;', './harness': 'export const x = 1;' });
  const impact = await createEnterpriseExecution({ consumer: path, catalog: async () => null, sourceConsumer: path, project: path, readPolicy: async () => ({}) }).impact();
  assert.equal(impact.status, 'unavailable');
  clean(impact);
});

test('a machine-trust request is bounded well below a report snapshot', async t => {
  const path = await folder(t), report = createReportAdapter(path);
  const post = await serve(t, (...args) => report.handle(...args));
  for (const size of [520 * 1024, 2 * 1024 * 1024]) {
    const refused = await post('/api/machine-trust', JSON.stringify({ pad: 'x'.repeat(size) })).catch(error => ({ status: 413, text: 'machine trust request ' + error.name }));
    assert.equal(refused.status, 413, String(size));
    assert.match(refused.text, /machine trust request/i);
  }
  assert.notEqual((await post('/api/machine-trust', JSON.stringify({ pad: 'x'.repeat(300 * 1024) }))).status, 413);
  assert.notEqual((await post('/api/report-render', JSON.stringify({ pad: 'x'.repeat(700 * 1024) }))).status, 413);
});
