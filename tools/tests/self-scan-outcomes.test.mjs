import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEnterpriseGithub } from '../server/enterprise-github.mjs';
import { createOrgSelfScan, rollup } from '../server/org-self-scan.mjs';
import { matchSummaries } from '../service/self-scan-match.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const blobOf = text => createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');
const config = { repository: 'test-org/policies', baseBranch: 'main', policyPath: '.aih/organization.json', profilesDirectory: 'team/profiles' };
const commitSha = '1'.repeat(40);

// An organization repository the way Scan sees it: item folders, and a few files outside them.
const files = {
  'README.md': 'Organization repository\n',
  '.aih/organization.json': '{}\n',
  'skills/org-helper/SKILL.md': 'helper\n',
  'skills/org-helper/notes.md': 'notes\n',
  'skills/org-review/SKILL.md': 'review\n',
  'agents/reviewer.md': 'reviewer\n',
};
const repo = Object.entries(files).map(([path, text]) => ({ path, mode: '100644', sha256: sha256(text) }));
const listed = (prefix, names) => names.map(name => ({ path: name, mode: '100644', sha256: sha256(files[prefix + name]) }));

/** Scan's summaries of that repository: the root summary lists only the files outside the item folders. */
const summaries = {
  root: { scanKey: 'git-sha1:' + 'a'.repeat(40), label: 'CAUTION', coverage: 'partial', files: listed('', ['.aih/organization.json', 'README.md']) },
  helper: { scanKey: 'git-sha1:' + 'b'.repeat(40), label: 'CLEAN', coverage: 'complete', files: listed('skills/org-helper/', ['SKILL.md', 'notes.md']) },
  review: { scanKey: 'git-sha1:' + 'c'.repeat(40), label: 'CLEAN', coverage: 'complete', files: listed('skills/org-review/', ['SKILL.md']) },
  agents: { scanKey: 'git-sha1:' + 'd'.repeat(40), label: 'CLEAN', coverage: 'complete', files: listed('agents/', ['reviewer.md']) },
};

test('a whole-repository summary in Scan’s shape is partial, and the item folders are exact', () => {
  const rows = matchSummaries(Object.values(summaries), repo);
  const byKey = Object.fromEntries(rows.map(row => [row.scanKey.slice(-40)[0], row]));
  assert.equal(byKey.a.outcome, 'partial');
  assert.equal(byKey.a.matched, false, 'a partial summary is never an exact match');
  assert.equal(byKey.a.exactFolder, false);
  assert.match(byKey.a.reason, /lists 2 of the 6 files/);
  for (const key of ['b', 'c', 'd']) { assert.equal(byKey[key].outcome, 'exact', key); assert.equal(byKey[key].matched, true, key); }
  assert.equal(rollup(rows), 'partial');
  assert.equal(rollup(rows.filter(row => row.outcome === 'exact')), 'matched');
});

test('a listed file that is missing or changed makes a result differ', () => {
  const changed = { ...summaries.helper, files: [summaries.helper.files[0], { ...summaries.helper.files[1], sha256: sha256('other') }] };
  const [row] = matchSummaries([changed], repo);
  assert.equal(row.outcome, 'differs');
  assert.equal(row.matched, false);
  assert.match(row.reason, /1 of 2 files match/);
  const absent = { ...summaries.agents, files: [{ path: 'gone.md', mode: '100644', sha256: sha256('gone') }] };
  assert.equal(matchSummaries([absent], repo)[0].outcome, 'differs');
  assert.equal(matchSummaries([{ ...summaries.agents, files: [] }], repo)[0].outcome, 'differs');
  // Differs outranks partial: one changed result decides the state of the set.
  assert.equal(rollup(matchSummaries([summaries.root, changed], repo)), 'differs');
  assert.equal(rollup([]), 'empty');
});

function nested() {
  const trees = new Map(), blobs = new Map();
  const build = (entries, label) => {
    const direct = [], folders = new Map();
    for (const [path, text] of entries) {
      const slash = path.indexOf('/');
      if (slash < 0) { blobs.set(blobOf(text), text); direct.push({ path, sha: blobOf(text), type: 'blob', mode: '100644' }); }
      else { const name = path.slice(0, slash); (folders.get(name) ?? folders.set(name, []).get(name)).push([path.slice(slash + 1), text]); }
    }
    for (const [name, inner] of folders) direct.push({ path: name, sha: build(inner, label + '/' + name), type: 'tree', mode: '040000' });
    const sha = createHash('sha1').update('tree ' + label + JSON.stringify(direct)).digest('hex');
    trees.set(sha, direct);
    return sha;
  };
  return { rootTree: build(Object.entries(files), ''), trees, blobs };
}

async function host(t, summaryList) {
  const state = await mkdtemp(join(tmpdir(), 'aih-self-scan-outcomes-'));
  t.after(() => rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const { rootTree, trees, blobs } = nested();
  async function request(method, endpoint) {
    if (endpoint === 'user') return { id: 7, login: 'admin' };
    const route = endpoint.slice(('repos/' + config.repository).length);
    if (route === '') return { full_name: config.repository, permissions: { pull: true, push: true } };
    if (route === '/git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: commitSha } };
    if (route.startsWith('/git/commits/')) return { sha: route.split('/').at(-1), tree: { sha: rootTree }, parents: [] };
    if (route.startsWith('/git/trees/')) { const id = route.split('/').at(-1); return { sha: id, tree: trees.get(id) }; }
    if (route.startsWith('/git/blobs/')) {
      const id = route.split('/').at(-1), bytes = Buffer.from(blobs.get(id));
      return { sha: id, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') };
    }
    throw new Error('Unexpected ' + endpoint);
  }
  // The Scan host's matching, run by the same module the product uses, over the summaries Scan would have written.
  const consumer = join(state, 'consumer');
  await mkdir(join(consumer, 'service'), { recursive: true });
  await writeFile(join(consumer, 'summaries.json'), JSON.stringify(summaryList));
  await writeFile(join(consumer, 'service', 'core-service.mjs'), `
import { readFileSync } from 'node:fs';
import { matchSummaries } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'service', 'self-scan-match.mjs')).href)};
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks));
if (input.op === 'selfScanMatch') process.stdout.write(JSON.stringify({ ok: true, status: 'read', matches: matchSummaries(JSON.parse(readFileSync('summaries.json', 'utf8')), input.repo), problems: [] }));
else process.stdout.write(JSON.stringify({ ok: true, status: 'read', keys: [], problems: [], results: [] }));
`);
  const enterpriseGithub = createEnterpriseGithub({ config, request, recoveryDirectory: join(state, 'recovery') });
  const scanRuns = { root: join(state, 'scan-output'), run: async () => ({ status: 'ok', results: [], output: { runId: 'run', keys: [{ key: 'k' }] } }) };
  return createOrgSelfScan({ consumerDir: consumer, enterpriseGithub, scanRuns, stateDirectory: state });
}

test('a correct whole-repository self-scan reads as partial, never as a mismatch or a match', async t => {
  const selfScan = await host(t, Object.values(summaries));
  const { task } = await selfScan.start({ mode: 'here' });
  assert.equal(task.status, 'partial');
  assert.deepEqual(task.matches.map(row => row.outcome).sort(), ['exact', 'exact', 'exact', 'partial']);
  assert.ok(task.matches.filter(row => row.outcome === 'exact').every(row => /^[0-9a-f]{40}$/.test(row.repositoryTree ?? '')), 'each exact folder carries its repository tree');
  assert.equal(task.matches.find(row => row.outcome === 'partial').repositoryTree, undefined);
  const returned = await selfScan.importResult({ task: task.id, files: ['{}'] });
  assert.equal(returned.import.status, 'partial');
  assert.deepEqual([returned.import.matched, returned.import.partial, returned.import.differs, returned.import.unmatched], [3, 1, 0, 1]);
  assert.equal(returned.task.status, 'partial');
  assert.match(returned.authentication, /A partial summary says nothing about the rest of its folder/);
});

test('exact results set the task to matched, and a changed file sets it to differs', async t => {
  const exact = await host(t, [summaries.helper, summaries.review, summaries.agents]);
  assert.equal((await exact.start({ mode: 'here' })).task.status, 'matched');
  const changed = { ...summaries.helper, files: [summaries.helper.files[0], { ...summaries.helper.files[1], sha256: sha256('other') }] };
  const differs = await host(t, [summaries.root, changed, summaries.review]);
  const { task } = await differs.start({ mode: 'here' });
  assert.equal(task.status, 'differs');
  assert.deepEqual(task.matches.map(row => row.outcome).sort(), ['differs', 'exact', 'partial']);
  const returned = await differs.importResult({ task: task.id, files: ['{}'] });
  assert.equal(returned.import.status, 'differs');
  assert.deepEqual([returned.import.matched, returned.import.partial, returned.import.differs], [1, 1, 1]);
});
