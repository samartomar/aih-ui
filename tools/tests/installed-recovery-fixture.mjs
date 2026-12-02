import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApprovedPersonal } from '../server/approved-personal.mjs';
import { createInstalledStore } from '../server/installed-maintenance.mjs';
import { operationModules, readOwnFolder } from '../server/project-operations.mjs';
import { createRecoveryRecords } from '../server/recovery-records.mjs';
import { createLocalCatalog } from '../workbench/local-catalog.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';

export async function writeCatalog(consumer, directory, project) {
  const { api: reader } = await loadPublic(consumer, '@aihq/catalog', './reader');
  const source = await readOwnFolder(operationModules(loadPublic, consumer, reader), project, { path: 'fixture' });
  const document = JSON.stringify(source.content);
  const sha256 = createHash('sha256').update(document).digest('hex');
  await mkdir(join(directory, 'public'), { recursive: true });
  await mkdir(join(directory, 'catalog-materials'), { recursive: true });
  await writeFile(join(directory, 'public', 'catalog.json'), JSON.stringify({
    data: { repository: 'https://github.com/samartomar/aih-catalog', commit: 'a'.repeat(40),
      files: [{ path: 'data/' + source.content.framework.id + '/content.json', sha256 }] }, documents: [document],
  }));
  await Promise.all(source.supplied.map(file => writeFile(join(directory, 'catalog-materials', file.sha256), file.bytes)));
  return source.content.items.map(item => ({ id: sha256 + '/' + item.id, itemId: item.id }));
}

export function openCatalog({ consumer, project, stateDirectory, directory }) {
  const store = createInstalledStore(stateDirectory);
  const recoveryRecords = createRecoveryRecords(store, project);
  // Fixture snapshots substitute for the checked Catalog inputs the production host builds from its pin.
  const catalog = async () => createLocalCatalog(consumer, undefined, directory, {}, {
    status: 'verified', snapshot: JSON.parse(await readFile(join(directory, 'public', 'catalog.json'), 'utf8')),
  });
  return { store, recoveryRecords, catalog, projectApi: createApprovedPersonal({ consumer, project, recoveryRecords, catalog, sourceConsumer: directory }) };
}

if (process.argv[2] === '--apply-catalog') {
  const fixture = JSON.parse(process.argv[3]);
  const { project, items } = fixture;
  const { projectApi } = openCatalog(fixture);
  const session = 'fixture-install';
  const prepared = await projectApi.prepare({ binding: project, client: 'codex', session, items });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
  assert.ok(prepared.review.steps.length >= 16);
  await new Promise(resolve => process.send({ steps: prepared.review.steps }, resolve));
  const result = await projectApi.apply({ id: prepared.id, session, reviewDigest: prepared.review.reviewDigest, confirmed: true });
  process.send({ completion: result.completion, reason: result.reason });
}
