import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const catalogRepository = 'https://github.com/samartomar/aih-catalog';
export const catalogInputError = message => Object.assign(Error(message), { code: 'CATALOG_INPUT_INVALID', status: 400 });

// Set by the service entry point from the host's own request, never from a browser's input.
let host;
export function setHostCatalog(value) {
  host = value && typeof value.directory === 'string' ? value : undefined;
}
const named = directory => host && directory && resolve(host.directory) === resolve(directory) ? host : undefined;
// The host verified this snapshot against its Git commit. Any other read of the same folder carries no pin.
export const verifiedSnapshot = directory => named(directory)?.snapshot;
export const unverifiedReason = directory => named(directory)?.reason;

export async function readCatalogSnapshot(inputRoot, readContent) {
  return parseCatalogSnapshot(verifiedSnapshot(inputRoot) ?? JSON.parse(await readFile(join(inputRoot, 'public', 'catalog.json'), 'utf8')), readContent);
}

// The host chooses the snapshot, and Catalog validates each exact document.
export function parseCatalogSnapshot(snapshot, readContent) {
  const { data, documents } = snapshot ?? {};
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
