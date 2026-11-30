import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEnterpriseGithub } from '../server/enterprise-github.mjs';
import { createOrgSelfScan, handoffCommand, quoted } from '../server/org-self-scan.mjs';
import { nameProblems, writeContained } from '../server/portable-names.mjs';

const config = { repository: 'test-org/policies', baseBranch: 'main', policyPath: '.aih/organization.json', profilesDirectory: 'team/profiles' };
const sha = char => char.repeat(40);
const commitSha = sha('1'), rootTree = sha('2');
const blobOf = text => createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');

/** A stub GitHub holding one root tree. No name in it is ever pushed anywhere. */
function stubGithub(entries) {
  const blobs = new Map(entries.map(entry => [blobOf(entry.text), entry.text]));
  const tree = entries.map(entry => ({ path: entry.path, sha: blobOf(entry.text), type: 'blob', mode: entry.mode ?? '100644' }));
  const writes = [];
  async function request(method, endpoint) {
    if (method !== 'GET') writes.push(endpoint);
    if (endpoint === 'user') return { id: 7, login: 'admin' };
    const route = endpoint.slice(('repos/' + config.repository).length);
    if (route === '') return { full_name: config.repository, permissions: { pull: true, push: true } };
    if (route === '/git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: commitSha } };
    if (route.startsWith('/git/commits/')) return { sha: commitSha, tree: { sha: rootTree }, parents: [] };
    if (route.startsWith('/git/trees/')) return { sha: rootTree, tree };
    if (route.startsWith('/git/blobs/')) {
      const id = route.split('/').at(-1), bytes = Buffer.from(blobs.get(id));
      return { sha: id, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') };
    }
    throw new Error('Unexpected ' + endpoint);
  }
  return { request, writes };
}

async function selfScanHost(t, entries) {
  const state = await mkdtemp(join(tmpdir(), 'aih-self-scan-names-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const github = stubGithub(entries);
  const enterpriseGithub = createEnterpriseGithub({ config, request: github.request, recoveryDirectory: join(state, 'recovery') });
  const scans = [];
  const scanRuns = { root: join(state, 'scan-output'), run: async input => {
    scans.push({ ...input, text: await readFile(join(input.folder, 'skills', 'x', 'SKILL.md'), 'utf8').catch(() => null) });
    return { status: 'ok', results: [], output: {} };
  } };
  const selfScan = createOrgSelfScan({ consumerDir: state, enterpriseGithub, scanRuns, stateDirectory: state });
  return { state, selfScan, scans, github };
}

const planted = '..\\..\\..\\outside\\planted.txt';

test('unsafe repository names are found, each with its reason', () => {
  const bad = [planted, 'a/../b', 'dir\\file', 'C:evil', 'a:b', 'nul', 'CON.txt', 'aux.tar.gz', 'COM1', 'lpt9.log', 'trailing.', 'trailing ', 'bell\u0007', 'null\u0000byte', '.git/config', 'what?.md', 'stream.txt:hidden'];
  for (const path of bad) assert.equal(nameProblems([path]).length, 1, JSON.stringify(path));
  assert.equal(nameProblems(['README.md', 'skills/a/SKILL.md', '.github/ci.yml', 'docs/con-tent.md', 'src/aux2/x.js', 'a b/c d.md']).length, 0);
  assert.equal(nameProblems(['Skills/A.md', 'skills/a.md']).length, 1, 'a case duplicate');
  assert.equal(nameProblems(['dir', 'DIR/file']).length, 1, 'a file and a folder that differ only by case');
});

test('a revision with a traversal name writes nothing, runs no scan and reports the name', async t => {
  const host = await selfScanHost(t, [{ path: 'README.md', text: 'hello' }, { path: planted, text: 'planted' }]);
  const { task } = await host.selfScan.start({ mode: 'here' });
  assert.equal(task.status, 'refused');
  assert.match(task.reason, /outside/);
  assert.match(task.reason, /nothing was written/);
  assert.equal(host.scans.length, 0, 'no scan started');
  assert.equal(host.github.writes.length, 0, 'nothing pushed to the stub');
  // Neither the intended source folder nor anything beside it exists, on any separator reading.
  assert.deepEqual((await readdir(host.state)).filter(name => name !== 'org-self-scan' && name !== 'recovery'), []);
  for (const name of await readdir(join(host.state, 'org-self-scan'))) assert.ok(name.endsWith('.json'), name + ' is a task record, not a source folder');
});

test('one bad name among many refuses the whole run and no good file is written first', async t => {
  const host = await selfScanHost(t, [{ path: 'a.md', text: 'a' }, { path: 'b.md', text: 'b' }, { path: 'Notes.md', text: 'n' }, { path: 'notes.md', text: 'N' }]);
  const { task } = await host.selfScan.start({ mode: 'here' });
  assert.equal(task.status, 'refused');
  assert.match(task.reason, /duplicates/);
  assert.equal(host.scans.length, 0);
  assert.deepEqual((await readdir(join(host.state, 'org-self-scan'))).filter(name => !name.endsWith('.json')), []);
});

test('an ordinary revision is still written and scanned', async t => {
  const host = await selfScanHost(t, [{ path: 'README.md', text: 'hello' }, { path: 'skills/x/SKILL.md', text: 'skill' }]);
  const { task } = await host.selfScan.start({ mode: 'here' });
  assert.equal(host.scans.length, 1, task.reason);
  assert.equal(host.scans[0].text, 'skill', 'the file was written where the scan read it');
});

test('writeContained refuses an existing file, a link in the way and a name that leaves the folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aih-contained-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'), outside = join(root, 'outside');
  await mkdir(outside);
  await writeContained(source, 'a/b.txt', Buffer.from('one'));
  await assert.rejects(writeContained(source, 'a/b.txt', Buffer.from('two')), /EEXIST/, 'never overwrites');
  await assert.rejects(writeContained(source, planted, Buffer.from('x')), error => error.code === 'UNSAFE_NAME');
  await assert.rejects(writeContained(source, '../outside/x.txt', Buffer.from('x')), error => error.code === 'UNSAFE_NAME');
  await symlink(outside, join(source, 'link'), 'junction');
  await assert.rejects(writeContained(source, 'link/escape.txt', Buffer.from('x')), error => error.code === 'UNSAFE_NAME');
  assert.deepEqual(await readdir(outside), [], 'nothing reached the folder the link points at');
  assert.ok((await lstat(join(source, 'link'))).isSymbolicLink());
});

test('the hand-off command is quoted for its shell, keeps bytes exact and cannot start an option', () => {
  const task = { repository: 'test-org/policies', commitSha, id: '12345678-aaaa-bbbb-cccc-dddddddddddd', path: "docs/it's here" };
  const powershell = handoffCommand(task, 'powershell'), posix = handoffCommand(task, 'posix');
  for (const lines of [powershell, posix]) {
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^git -c core\.autocrlf=false clone /);
    assert.match(lines[2], /^git -c core\.autocrlf=false checkout [0-9a-f]{40}$/);
  }
  assert.equal(powershell[3], "aih-scan scan './docs/it''s here' --out '../aih-self-scan-12345678' --origin local");
  assert.equal(posix[3], "aih-scan scan './docs/it'\\''s here' --out '../aih-self-scan-12345678' --origin local");
  assert.equal(quoted('$(calc); `x`', 'posix'), "'$(calc); `x`'");
  assert.match(handoffCommand({ ...task, path: '--help' }, 'posix')[3], /scan '\.\/--help'/);
  assert.match(handoffCommand({ ...task, path: '' }, 'posix')[3], /scan '\.\/'/);
});
