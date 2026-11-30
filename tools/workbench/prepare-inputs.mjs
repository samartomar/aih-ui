import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { catalogRepository } from '../service/catalog-snapshot.mjs';
import { loadPublic } from './local-packages.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function writeToolData(output, source, report, entries) {
  const combination = report.recipes.find(entry => entry.id === 'code-intelligence-trio');
  if (!combination) throw Error('The published Catalog report has no code-intelligence-trio recipe.');
  const recipe = { ...combination, data: source };
  const qualifications = {};
  for (const { name, bytes } of entries) {
    const digest = sha256(bytes);
    if (name !== digest + '.json') throw Error('Qualification bytes differ from their published digest.');
    qualifications[digest] = JSON.parse(bytes);
  }
  const dest = join(output, 'public', 'workbench');
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, 'tool-setup-data.json'), JSON.stringify({ source, recipe, qualifications }));
}

async function prepareLegacyToolData(consumer, archive) {
  const { data: { repository, commit } } = JSON.parse(await readFile(join(consumer, 'public', 'catalog.json'), 'utf8'));
  const report = JSON.parse(await readFile(join(archive, 'port-report', 'ai-setup.json'), 'utf8'));
  const root = join(archive, 'data', 'qualifications');
  const names = (await readdir(root)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
  const entries = await Promise.all(names.map(async name => ({ name, bytes: await readFile(join(root, name)) })));
  await writeToolData(consumer, { repository, commit }, report, entries);
}

async function preparePinnedInputs(consumer, output, options) {
  const { api: node } = await loadPublic(consumer, '@aihq/catalog', './node');
  const { api: reader } = await loadPublic(consumer, '@aihq/catalog', './reader');
  const staging = await mkdtemp(join(tmpdir(), 'aih-workbench-catalog-'));
  async function acquire(repository, commit, subpath) {
    const directory = await mkdtemp(join(staging, 'source-'));
    const result = await node.fetchSource({ kind: 'git', repository, ref: commit, ...(subpath && { subpath }) },
      { outDir: directory, timeoutMs: 60000 });
    if (result.status !== 'ok' || result.source.repository !== repository ||
        result.source.commit !== commit || result.source.subpath !== subpath) {
      throw Error('Catalog could not acquire the exact Git source ' + repository + ' at ' + commit + '.');
    }
    return result;
  }
  try {
    const pin = { repository: catalogRepository, commit: options.catalogCommit };
    const input = await acquire(pin.repository, pin.commit, 'data');
    const records = input.files.filter(file => /^[a-z0-9-]+\/content\.json$/.test(file.path)).map(file => {
      const bytes = Buffer.from(file.bytes);
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const result = reader.readContent(bytes);
      if (sha256(bytes) !== file.sha256 || result.status !== 'ok' ||
          file.path !== result.content.framework.id + '/content.json') {
        throw Error('Catalog could not verify the content document ' + file.path + '.');
      }
      return { text, content: result.content, identity: { path: 'data/' + file.path, sha256: file.sha256 } };
    });
    const acquired = new Map();
    if (!records.length) throw Error('The selected Git data revision contains no Catalog documents.');
    await mkdir(join(output, 'public'), { recursive: true });
    for (const sourceItem of options.sourceItems) {
      const selected = records.flatMap(({ content }) => content.items.filter(item => item.id === sourceItem)
        .map(item => ({ content, item })));
      if (selected.length !== 1) throw Error('Choose one exact item from the pinned Catalog data.');
      const { content, item } = selected[0];
      const refs = [...item.files, ...Object.values(item.editions ?? {}).flatMap(edition => edition.files ?? [])];
      const origins = new Set(refs.map(file => file.sourceId));
      const noticesOf = entries => entries.flatMap(source => source.notices ?? []);
      await mkdir(join(output, 'catalog-materials'), { recursive: true });
      // Files Catalog generated from a pinned source travel in the same data revision.
      const generated = refs.map(ref => input.files.find(file => file.path === content.framework.id + '/generated/' + ref.sourcePath &&
        file.sha256 === ref.sha256 && file.bytes && sha256(file.bytes) === ref.sha256));
      if (generated.every(Boolean)) {
        for (const [index, ref] of refs.entries()) await writeFile(join(output, 'catalog-materials', ref.sha256), generated[index].bytes);
        continue;
      }
      const origin = content.sources.find(source => origins.size === 1 && origins.has(source.id));
      if (origin?.kind !== 'git') throw Error('The item needs exact materials from a host-prepared source cache.');
      const cacheKey = JSON.stringify([origin.repository, origin.commit, origin.subpath]);
      const cache = acquired.get(cacheKey) ?? await acquire(origin.repository, origin.commit, origin.subpath);
      const first = !acquired.size;
      acquired.set(cacheKey, cache);
      const files = cache.files.filter(file => file.bytes).map(file => ({
        ...file, bytes: { data: Buffer.from(file.bytes).toString('base64') },
      }));
      if (refs.some(ref => !files.some(file => file.path === ref.sourcePath && file.sha256 === ref.sha256 &&
          sha256(Buffer.from(file.bytes.data, 'base64')) === ref.sha256))) {
        throw Error('A selected material is missing or differs from its Catalog digest.');
      }
      // The first item's source is the planning cache. Every named item's files and notices are also kept by digest.
      if (first) await writeFile(join(output, 'source-cache.json'), JSON.stringify({ status: 'ok', source: cache.source, files }));
      const notices = noticesOf(content.sources.filter(source => source.repository === origin.repository && source.commit === origin.commit));
      for (const ref of [...refs, ...notices]) {
        const file = files.find(entry => entry.path === ref.sourcePath && entry.sha256 === ref.sha256);
        if (file) await writeFile(join(output, 'catalog-materials', ref.sha256), Buffer.from(file.bytes.data, 'base64'));
      }
    }
    if (options.toolSetup) {
      const report = await acquire(pin.repository, pin.commit, 'port-report');
      const recipeReport = report.files.find(file => file.path === 'ai-setup.json');
      if (!recipeReport || sha256(recipeReport.bytes) !== recipeReport.sha256) throw Error('Could not verify the Tool Setup report.');
      const entries = input.files.filter(file => /^qualifications\/[0-9a-f]{64}\.json$/.test(file.path))
        .map(file => ({ name: file.path.slice('qualifications/'.length), bytes: Buffer.from(file.bytes) }));
      await writeToolData(output, pin, JSON.parse(Buffer.from(recipeReport.bytes)), entries);
    }
    const data = { ...pin, files: records.map(record => record.identity) };
    await writeFile(join(output, 'public', 'catalog.json'), JSON.stringify({ data, documents: records.map(record => record.text) }));
    process.stdout.write(JSON.stringify({ AIH_APPROVED_CATALOG_INPUTS: output, catalog: pin, documents: records.length }) + '\n');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const [consumer, output, ...args] = process.argv.slice(2);
if (!consumer || !output) throw Error('Supply the installed consumer and output directory.');
if (!args.length) {
  await prepareLegacyToolData(resolve(consumer), resolve(output));
} else {
  const options = { sourceItems: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--catalog-commit' && !options.catalogCommit) options.catalogCommit = args[++i];
    else if (args[i] === '--source-item') options.sourceItems.push(args[++i]);
    else if (args[i] === '--tool-setup' && !options.toolSetup) options.toolSetup = true;
    else throw Error('Expected --catalog-commit <commit> [--source-item <id>]... [--tool-setup].');
  }
  if (!/^[0-9a-f]{40}$/.test(options.catalogCommit) ||
      options.sourceItems.some(item => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(item ?? ''))) {
    throw Error('Supply an exact Catalog Git commit and a valid source item ID.');
  }
  await preparePinnedInputs(resolve(consumer), resolve(output), options);
}
