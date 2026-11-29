import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const [admin, member, fixtureRoot, content, workspace] = process.argv.slice(2);
if (!admin || !member || !fixtureRoot || !content || !workspace) {
  throw new Error('Supply the two isolated host URLs, their fixture root, and valid Catalog and workspace documents.');
}
const root = await realpath(fixtureRoot);
const request = async (origin, endpoint, body) => {
  const response = await fetch(new URL(endpoint, origin), body === undefined ? {} : {
    method: 'POST', headers: { Origin: new URL(origin).origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return response.json();
};
const parties = await Promise.all([admin, member].map(async origin => {
  const configured = await request(origin, '/api/approved-enterprise');
  assert.equal(configured.status, 'configured');
  const project = await realpath(configured.project);
  const rel = relative(root, project);
  assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep), 'Each project must be within the isolated fixture root.');
  return { origin, project };
}));
assert.notEqual(parties[0].project, parties[1].project);

const folder = 'setup-isolation-' + randomUUID();
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Workbench Fixture', '-c',
  'user.email=workbench@example.invalid', ...args], { stdio: 'pipe', windowsHide: true });
const text = await readFile(workspace, 'utf8');
const versions = ['22.13.0', '24.15.0'];
const receipts = [];
for (const [index, { project }] of parties.entries()) {
  const source = join(project, folder);
  await mkdir(source);
  await writeFile(join(source, 'notes.txt'), 'Source fixture ' + index);
  if (index === 0) {
    await copyFile(content, join(source, 'content.json'));
  } else {
    await writeFile(join(source, 'content.json'), '{"schema":"urn:example:wrong-family:1.0.0"}');
  }
  await writeFile(join(project, '.nvmrc'), versions[index] + '\n', { flag: 'wx' });
  const checkout = join(source, 'checkout');
  await mkdir(checkout);
  git(checkout, 'init', '-q');
  git(checkout, 'remote', 'add', 'origin', 'https://github.com/acme/' + (index === 0 ? 'api' : 'ui'));
  git(checkout, 'commit', '-m', 'Create fixture checkout', '--allow-empty', '-q');
}

for (const [index, { origin, project }] of parties.entries()) {
  const other = parties[1 - index].project;
  const setup = input => request(origin, '/api/approved-setup', { ...input, hostProject: other });
  const source = await setup({ action: 'acquire-source', input: './' + folder });
  const expected = createHash('sha256').update('Source fixture ' + index).digest('hex');
  const outside = await setup({ action: 'acquire-source', input: join(other, folder) });
  const record = await setup({ action: 'verify-content', path: folder + '/content.json' });
  const binding = await setup({ action: 'workspace', workspaceAction: 'check', memberId: index === 0 ? 'api' : 'ui',
    path: folder + '/checkout', text });
  const diagnostic = await request(origin, '/api/report-diagnostics', { action: 'project', project: other, hostProject: other });
  const catalog = await request(origin, '/api/authoring-catalog');
  const item = catalog.items.find(row => row.itemId === 'superpowers.skill.brainstorming');
  assert.ok(item, 'Use the prepared Catalog fixture with Superpowers.');
  const preview = await setup({ action: 'preview-selections', ids: [item.id], client: 'claude-code', scope: 'project' });
  const planned = await request(origin, '/api/approved-catalog-plan?' + new URLSearchParams({ item: item.id, client: 'claude-code' }));
  const inspected = await setup({ action: 'inspect-item', id: item.id, clients: ['claude-code'], scope: 'project' });
  receipts.push({ projectMatch: source.files?.find(file => file.path === 'notes.txt')?.sha256 === expected,
    outside: outside.status, reader: record.status, checkoutOutcome: binding.value?.outcome,
    checkoutMatches: binding.value?.observed?.root === join(project, folder, 'checkout'),
    diagnostics: diagnostic.facts, diagnosticsStatus: diagnostic.status,
    pinned: catalog.catalogPin, preview: preview.data, prepared: planned.plan?.data, inspector: inspected.data });
}
console.log(JSON.stringify(receipts, null, 2));
for (const [index, receipt] of receipts.entries()) {
  assert.equal(receipt.projectMatch, true);
  assert.equal(receipt.outside, 'unavailable');
  assert.equal(receipt.reader, index === 0 ? 'ok' : 'invalid');
  assert.equal(receipt.checkoutOutcome, 'ready');
  assert.equal(receipt.checkoutMatches, true);
  assert.equal(receipt.diagnosticsStatus, 'complete');
  assert.ok(receipt.diagnostics.some(fact => fact.value === versions[index]));
  assert.ok(!receipt.diagnostics.some(fact => fact.value === versions[1 - index]));
  assert.match(receipt.pinned?.commit, /^[a-f0-9]{40}$/);
  for (const key of ['preview', 'prepared', 'inspector']) assert.deepEqual(receipt[key], receipt.pinned);
}
