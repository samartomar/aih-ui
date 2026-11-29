import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApprovedAdapter } from '../server/approved.mjs';
import { createEnterpriseGithub } from '../server/enterprise-github.mjs';

async function fixture(t, config, request) {
  const consumer = await mkdtemp(join(tmpdir(), 'aih-project-authority-'));
  t.after(() => rm(consumer, { recursive: true, force: true }));
  const project = join(consumer, 'project');
  await mkdir(project);
  await mkdir(join(consumer, 'service'));
  await writeFile(join(consumer, 'service', 'core-service.mjs'),
    'process.stdout.write(JSON.stringify({ok:true,state:"read-only",items:[{id:"exact/item"}]}));');
  const enterpriseGithub = createEnterpriseGithub({ config, request });
  const adapter = await createApprovedAdapter(consumer, { enterpriseGithub, project });
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (await adapter.handle(request, response, path)) return;
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const session = randomUUID();
  async function call(path, body) {
    const response = await fetch(origin + '/api/approved-personal' + path, body === undefined ? undefined : {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-aih-client': session },
      body: JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  }
  return { call, enterpriseGithub, project };
}

test('a managed destination keeps Personal mutations closed when configuration or policy is unavailable', async t => {
  const valid = { repository: 'team/policy', baseBranch: 'main', policyPath: 'policy.json', profilesDirectory: 'profiles' };
  const request = async () => { throw Error('GitHub currently unavailable'); };
  for (const config of [valid, { repository: 'incomplete-config' }]) {
    const host = await fixture(t, config, request);
    assert.equal((await host.enterpriseGithub.readConfig()).status, 'unavailable');
    assert.equal((await host.call('')).payload.code, 'MANAGED_PROJECT');
    for (const [action, payload] of [
      ['-prepare', { items: ['exact/item'], client: 'claude-code', binding: host.project }],
      ['-prepare', { operation: 'remove', managementId: 'item', items: [], client: 'claude-code', binding: host.project }],
      ['-apply', { id: randomUUID(), reviewDigest: 'a'.repeat(64), confirmed: true }],
      ['-cancel', { id: randomUUID(), reviewDigest: 'a'.repeat(64) }],
    ]) {
      const refused = await host.call(action, payload);
      assert.equal(refused.status, 403);
      assert.equal(refused.payload.code, 'MANAGED_PROJECT');
    }
  }
});

test('an independently configured Personal project keeps its ordinary review routes', async t => {
  const host = await fixture(t, {});
  assert.equal((await host.enterpriseGithub.readConfig()).status, 'unconfigured');
  assert.deepEqual(await host.call(''), { status: 200, payload: { status: 'configured', project: host.project } });
  const checked = await host.call('-prepare', { items: ['exact/item'], client: 'claude-code', binding: '' });
  assert.equal(checked.status, 200);
  assert.match(checked.payload.reason, /Confirm the project folder/);
  const refused = await host.call('-apply', { id: randomUUID(), reviewDigest: 'a'.repeat(64), confirmed: true });
  assert.equal(refused.status, 200);
  assert.match(refused.payload.reason, /Core review/);
});
