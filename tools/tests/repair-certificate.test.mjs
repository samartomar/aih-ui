import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { readPublicCaPem, withRepairCertificate } from '../service/repair-certificate.mjs';

const publicCa = await readFile(new URL('../consumer/fixtures/readiness-ca.pem', import.meta.url), 'utf8');

test('repair preview accepts public CA bundles and refuses oversized and mixed PEM inputs', () => {
  assert.ok(readPublicCaPem(`${publicCa}\n${publicCa}`));
  assert.equal(readPublicCaPem(publicCa.repeat(70)), null);
  assert.equal(readPublicCaPem(`${publicCa}\n-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----`), null);
  assert.equal(readPublicCaPem('-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----'), null);
});

test('each preview receives a disposable public certificate file and removes it even after a failed preparation', async () => {
  const supplied = readPublicCaPem(publicCa);
  const paths = [];
  const fail = Error('fixture preparation failure');
  async function prepare({ os, supplied: [entry] }) {
    assert.equal(os, false);
    paths.push(entry.file);
    assert.equal(await readFile(entry.file, 'utf8'), supplied);
    if (paths.length === 2) throw fail;
    return { status: 'ready' };
  }
  assert.deepEqual(await withRepairCertificate(supplied, prepare), { status: 'ready' });
  await assert.rejects(withRepairCertificate(supplied, prepare), fail);
  assert.notEqual(paths[0], paths[1]);
  for (const path of paths) await assert.rejects(access(path), { code: 'ENOENT' });
});
