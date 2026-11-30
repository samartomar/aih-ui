import { createHash } from 'node:crypto';
import * as producer from '@aihq/catalog/producer';
import * as reader from '@aihq/catalog/reader';

const refused = reason => ({ status: 'unavailable', reason });
const base64 = value => typeof value === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(value) ? Buffer.from(value, 'base64') : null;

/**
 * Checks one Catalog content record alone, or with its files. Catalog compares every supplied byte with the record.
 * A browser cannot read a file mode, so each file takes the executable flag its record declares.
 */
export async function checkRecord({ record, files }) {
  if (typeof producer.checkContent !== 'function' || typeof reader.readContent !== 'function') {
    return refused('The pinned Catalog package publishes no record check.');
  }
  const document = base64(record);
  if (!document || document.length > 2 * 1024 * 1024) return refused('Choose a Catalog content document up to 2 MB.');
  const read = reader.readContent(document);
  if (read.status !== 'ok') return { status: 'ok', stage: 'record', record: { status: read.status, problems: read.problems ?? [], reason: read.reason } };
  const { content } = read;
  // Catalog names a supplied file by its path alone, whichever source or edition declares it.
  const declared = new Map(content.items.flatMap(item => [item, ...Object.values(item.editions ?? {})]).flatMap(part => part.files ?? [])
    .toReversed().map(file => [file.sourcePath, file]));
  let supplied;
  if (files !== undefined) {
    if (!Array.isArray(files) || !files.length || files.length > 512) return refused('Supply between 1 and 512 item files.');
    const sourceId = content.sources[0]?.id;
    supplied = [];
    for (const file of files) {
      const bytes = base64(file?.bytes);
      if (!bytes || typeof file.path !== 'string' || !file.path || file.path.length > 1024 || file.path.split('/').some(part => !part || part === '.' || part === '..')) {
        return refused('Every item file needs a source-relative path and its bytes.');
      }
      supplied.push({ path: file.path, bytes: new Uint8Array(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), mode: declared.get(file.path)?.executable ? '100755' : '100644' });
    }
  }
  const checked = await producer.checkContent(content, supplied);
  return { status: 'ok', stage: supplied ? 'files' : 'record', framework: content.framework.name, schema: content.schema, items: content.items.length,
    sources: content.sources.map(({ id, kind, repository, commit }) => ({ id, kind, repository, commit })), supplied: supplied?.length ?? 0,
    record: { status: checked.status, problems: checked.problems ?? [], pathReferences: checked.pathReferences ?? [] } };
}
