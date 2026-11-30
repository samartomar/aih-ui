import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createMachineTrust } from '../server/machine-trust.mjs';

const publicCa = await readFile(new URL('../consumer/fixtures/readiness-ca.pem', import.meta.url), 'utf8');
const session = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';

// A stand-in Core that records what it is asked, so the host's guards can be checked without touching any account.
async function fixture() {
  const consumer = await mkdtemp(join(tmpdir(), 'aih-machine-trust-test-'));
  const root = join(consumer, 'node_modules', '@aihq', 'core');
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@aihq/core', version: '0.0.0-test', type: 'module',
    exports: { '.': './dist/index.mjs', './harness': './dist/harness.mjs', './contracts': './dist/contracts.mjs' } }));
  await writeFile(join(root, 'dist/harness.mjs'), "export const repairIndex = [{ id: 'node-npm-ca', targets: ['npm'] }, { id: 'user-tools-ca', targets: ['git'] }];");
  await writeFile(join(root, 'dist/contracts.mjs'), 'export {};');
  await writeFile(join(root, 'dist/index.mjs'), `
import { readFileSync } from 'node:fs';
export const calls = globalThis.__calls ??= [];
let count = 0;
export async function prepare(request) {
  calls.push(['prepare', request]);
  const file = request.sources?.supplied?.[0]?.file;
  if (file) readFileSync(file);
  const digest = String(++count).padStart(64, 'a');
  return { status: 'ready', handle: { n: count }, review: { request: 'repair', scope: 'user', reviewDigest: digest, steps: [], environment: { repair: request.repair, targets: request.targets, route: request.route, network: 'off' } } };
}
export async function apply(handle, controls) {
  calls.push(['apply', handle.n, controls.reviewDigest]);
  return { status: 'ok', completion: 'complete', reviewDigest: controls.reviewDigest, steps: [], members: [] };
}
export async function prepareRemoval() { return { status: 'blocked', entries: [{ managementId: 'x', disposition: 'unavailable' }] }; }
export async function list() { return { status: 'ok', observation: 'complete', entries: [] }; }
`);
  return consumer;
}

test('a held review applies only with its own id, digest, session and an explicit confirmation', async t => {
  const consumer = await fixture();
  t.after(() => rm(consumer, { recursive: true, force: true }));
  const machine = createMachineTrust({ consumer });
  t.after(() => machine.close());
  const first = await machine.run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: publicCa }, session);
  assert.equal(first.status, 'ready');
  const digest = first.review.reviewDigest;
  const refuse = input => machine.run({ action: 'apply', id: first.id, reviewDigest: digest, confirmed: true, ...input }, input.session ?? session);
  assert.equal((await machine.run({ action: 'apply', id: first.id, reviewDigest: digest }, session)).status, 'invalid');
  assert.equal((await refuse({ session: other })).diagnostics[0].code, 'REVIEW_STALE');
  assert.equal((await refuse({ reviewDigest: 'b'.repeat(64) })).diagnostics[0].code, 'REVIEW_STALE');
  assert.equal((await refuse({ id: '00000000-0000-4000-8000-000000000009' })).status, 'rejected');
  const applied = await refuse({});
  assert.equal(applied.status, 'applied');
  assert.equal((await refuse({})).status, 'rejected', 'a review is single use');
});

test('a newer review replaces the held one and bad input never reaches Core', async t => {
  const consumer = await fixture();
  t.after(() => rm(consumer, { recursive: true, force: true }));
  const machine = createMachineTrust({ consumer });
  t.after(() => machine.close());
  const a = await machine.run({ action: 'prepare-repair', repair: 'user-tools-ca', target: 'git', route: 'file', certificate: publicCa }, session);
  const b = await machine.run({ action: 'prepare-repair', repair: 'user-tools-ca', target: 'git', route: 'file', certificate: publicCa }, session);
  assert.notEqual(a.id, b.id);
  assert.equal((await machine.run({ action: 'apply', id: a.id, reviewDigest: a.review.reviewDigest, confirmed: true }, session)).status, 'rejected');
  assert.equal((await machine.run({ action: 'prepare-repair', repair: 'jvm-ca', target: 'npm', route: 'file' }, session)).status, 'invalid');
  assert.equal((await machine.run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: 'not a certificate' }, session)).code, 'CERTIFICATE_INPUT_INVALID');
  assert.equal((await machine.run({ action: 'prepare-export', format: 'zip' }, session)).status, 'invalid');
  assert.equal((await machine.run({ action: 'prepare-export', format: 'pem', output: '../escape.pem' }, session)).status, 'invalid');
  assert.equal((await machine.run({ action: 'prepare-export', format: 'pem', output: 'C:/escape.pem' }, session)).status, 'invalid');
  assert.equal((await machine.run({ action: 'prepare-removal', managementId: 'not-published' }, session)).status, 'invalid');
  assert.equal((await machine.run({ action: 'prepare-repair' }, 'not-a-session')).status, 'invalid');
  assert.equal((await machine.run({ action: 'delete-everything' }, session)).status, 'invalid');
});

test('a managed host shows the review only and refuses every Apply before Core runs', async t => {
  const consumer = await fixture();
  t.after(() => rm(consumer, { recursive: true, force: true }));
  let managed = true;
  const machine = createMachineTrust({ consumer, managed: () => managed });
  t.after(() => machine.close());
  const core = await import(pathToFileURL(join(consumer, 'node_modules', '@aihq', 'core', 'dist', 'index.mjs')).href);
  const applied = () => core.calls.filter(([name]) => name === 'apply').length;
  const before = applied();
  const prepared = await machine.run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: publicCa }, session);
  assert.equal(prepared.status, 'ready');
  assert.ok(prepared.review.reviewDigest, 'the review is still shown');
  assert.equal(prepared.id, undefined, 'no held review to apply');
  assert.equal(prepared.applyRefused.code, 'MANAGED_HOST');
  const refused = await machine.run({ action: 'apply', id: '00000000-0000-4000-8000-000000000009', reviewDigest: prepared.review.reviewDigest, confirmed: true }, session);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.code, 'MANAGED_HOST');
  assert.equal(applied(), before, 'Core never applied');
  for (const input of [{ action: 'prepare-export', format: 'pem' }, { action: 'prepare-removal', managementId: 'node-npm-ca' }]) {
    const answer = await machine.run(input, session);
    assert.equal(answer.id, undefined);
  }
  managed = false;
  const open = await machine.run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: publicCa }, session);
  assert.ok(open.id, 'the same host applies once it is not managed');
});

test('an Apply from the Enterprise Admin route is refused', async t => {
  const consumer = await fixture();
  t.after(() => rm(consumer, { recursive: true, force: true }));
  const machine = createMachineTrust({ consumer });
  t.after(() => machine.close());
  const prepared = await machine.run({ action: 'prepare-repair', repair: 'node-npm-ca', target: 'npm', route: 'file', certificate: publicCa, role: 'admin' }, session);
  const answer = await machine.run({ action: 'apply', id: prepared.id, reviewDigest: prepared.review.reviewDigest, confirmed: true, role: 'admin' }, session);
  assert.equal(answer.code, 'ADMIN_ROUTE');
  const individual = await machine.run({ action: 'apply', id: prepared.id, reviewDigest: prepared.review.reviewDigest, confirmed: true, role: 'individual' }, session);
  assert.equal(individual.status, 'applied');
});
