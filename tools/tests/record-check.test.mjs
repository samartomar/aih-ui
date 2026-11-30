import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Set both to check every published content document with the installed Catalog: a consumer folder that holds
// @aihq/catalog, and a folder of content documents.
const consumer = process.env.AIH_TEST_CATALOG_CONSUMER, documents = process.env.AIH_TEST_CATALOG_DOCUMENTS;
const stub = {
  '@aihq/catalog/reader': 'export const readContent = bytes => ({ status: "ok", content: JSON.parse(bytes) });',
};
let supplied;
globalThis.recordCheckFiles = value => { supplied = value; };
stub['@aihq/catalog/producer'] = 'export const checkContent = async (content, files) => { globalThis.recordCheckFiles(files); return { status: "ok" }; };';
registerHooks({ resolve(specifier, context, next) {
  if (!specifier.startsWith('@aihq/catalog/')) return next(specifier, context);
  return consumer ? next(specifier, { ...context, parentURL: pathToFileURL(join(consumer, 'package.json')).href })
    : { url: 'data:text/javascript,' + encodeURIComponent(stub[specifier]), shortCircuit: true };
} });
const { checkRecord } = await import('../service/record-check.mjs');
const base64 = value => Buffer.from(value).toString('base64');

test('a record whose item has editions is checked, and edition files take their declared mode', { skip: Boolean(consumer) }, async () => {
  const file = (sourcePath, executable = false, sourceId = 'one') => ({ sourceId, sourcePath, executable });
  const record = { framework: { name: 'F' }, schema: 's', sources: [{ id: 'one' }, { id: 'two' }], items: [
    { id: 'a', files: [file('a.md')], editions: { kimi: { files: [file('kimi/run.sh', true)] }, opencode: {} } },
    { id: 'b', files: [file('b.sh', true, 'two')] }, { id: 'c' }] };
  const files = ['a.md', 'kimi/run.sh', 'b.sh'].map(path => ({ path, bytes: base64(path) }));
  const alone = await checkRecord({ record: base64(JSON.stringify(record)) });
  assert.deepEqual([alone.status, alone.stage, alone.items], ['ok', 'record', 3]);
  const whole = await checkRecord({ record: base64(JSON.stringify(record)), files });
  assert.deepEqual([whole.status, whole.supplied], ['ok', 3]);
  assert.deepEqual(supplied.map(row => [row.path, row.mode]), [['a.md', '100644'], ['kimi/run.sh', '100755'], ['b.sh', '100755']]);
  for (const bad of ['../x', 'a//b', '']) {
    assert.equal((await checkRecord({ record: base64(JSON.stringify(record)), files: [{ path: bad, bytes: '' }] })).status, 'unavailable');
  }
});

test('every published content document is checked by the installed Catalog', { skip: !consumer || !documents }, async () => {
  const names = readdirSync(documents).filter(name => name.endsWith('.json'));
  assert.equal(names.length, 19);
  let editions = 0;
  for (const name of names) {
    const bytes = readFileSync(join(documents, name)), content = JSON.parse(bytes);
    if (content.items.some(item => item.editions)) editions += 1;
    const alone = await checkRecord({ record: bytes.toString('base64') });
    assert.deepEqual([name, alone.status, alone.record.status, alone.items], [name, 'ok', 'ok', content.items.length]);
    const wrong = await checkRecord({ record: bytes.toString('base64'), files: [{ path: 'README.md', bytes: base64('x') }] });
    assert.deepEqual([name, wrong.status, wrong.stage, wrong.record.status], [name, 'ok', 'files', 'invalid']);
    assert.ok(wrong.record.problems.every(problem => problem.path && problem.message), name);
  }
  assert.equal(editions, 6);
});
