import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const catalogRepository = 'https://github.com/samartomar/aih-catalog';
export const catalogInputError = message => Object.assign(Error(message), { code: 'CATALOG_INPUT_INVALID', status: 400 });

// The host chooses the snapshot, and Catalog validates each exact document.
export async function readCatalogSnapshot(inputRoot, readContent) {
  const snapshot = JSON.parse(await readFile(join(inputRoot, 'public', 'catalog.json'), 'utf8'));
  const { data, documents } = snapshot;
  if (typeof data?.commit !== 'string' || !/^[a-f0-9]{40}$/.test(data.commit) || data.repository !== catalogRepository ||
      !Array.isArray(documents) || !Array.isArray(data.files) || !documents.length) {
    throw catalogInputError('A pinned Catalog data manifest and its content documents are required.');
  }
  if (data.files.some(file => typeof file?.path !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256))) {
    throw catalogInputError('A Catalog manifest entry has an invalid path or digest.');
  }
  const manifests = new Map(data.files.map(file => [file.path, file.sha256]));
  if (manifests.size !== data.files.length) throw catalogInputError('Duplicate Catalog manifest paths.');
  const records = documents.map(text => {
    if (typeof text !== 'string') throw catalogInputError('A Catalog content document must contain its exact text.');
    const bytes = Buffer.from(text);
    const read = readContent(bytes);
    if (read.status !== 'ok') throw catalogInputError('A Catalog content document did not read.');
    const content = read.content;
    const path = 'data/' + content.framework.id + '/content.json';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (manifests.get(path) !== sha256) throw catalogInputError('Content bytes differ from the pinned Catalog manifest.');
    manifests.delete(path);
    return { bytes, content, sha256 };
  });
  if (manifests.size) throw catalogInputError('Catalog document/manifest count differs.');
  return { data, records };
}
