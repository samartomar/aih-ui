import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStaticServer, listen } from '../server/static.mjs';
import { operationRefusal } from '../server/project-operations.mjs';

test('a foreign Host is refused for pages and endpoints, and only listed page assets are served', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aih-static-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'consumer'));
  await mkdir(join(root, 'app'));
  for (const name of ['index.html', 'app/one.js', 'consumer/package.json', 'settings.json']) await writeFile(join(root, name), '{}');
  let calls = 0;
  const server = createStaticServer(root, async (_request, response) => { calls++; response.end('{}'); return true; }, { assets: new Set(['index.html', 'app/one.js']) });
  const { port } = await listen(server, 0);
  t.after(() => server.close());
  const get = (path, host) => new Promise((resolve, reject) => request({ port, host: '127.0.0.1', path, headers: { host } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end());
  for (const host of ['127.0.0.1:' + port, 'localhost:' + port]) {
    for (const path of ['/', '/app/one.js', '/api/packages']) assert.equal(await get(path, host), 200, host + path);
    for (const path of ['/consumer/package.json', '/settings.json', '/app/../settings.json', '/app/two.js']) assert.equal(await get(path, host), 404, path);
  }
  const before = calls;
  for (const host of ['evil.invalid:' + port, '127.0.0.1', '127.0.0.1:1', 'localhost.evil.invalid:' + port]) {
    for (const path of ['/', '/app/one.js', '/api/packages', '/api/contract-check', '/api/tools']) assert.equal(await get(path, host), 403, host + path);
  }
  assert.equal(calls, before, 'A refused request reaches no endpoint.');
});

test('a system error or a local path never reaches a response', () => {
  const reason = error => operationRefusal(error).reason;
  for (const error of [Object.assign(Error("ENOENT: no such file or directory, open 'C:\\Users\\someone\\x.json'"), { code: 'ENOENT' }),
    Error('Cannot find module D:/work/private/index.mjs'), Error('failed at /home/someone/secret'), Error('see file:///c:/x'), Error('\\\\server\\share\\x is missing')]) {
    assert.equal(reason(error), 'The operation could not be prepared.', error.message);
  }
  assert.equal(reason(Error('Choose items found in this folder.')), 'Choose items found in this folder.');
  assert.equal(reason(Error('Fetch https://github.com/example/skills first.')), 'Fetch https://github.com/example/skills first.');
});
