import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createEnterpriseGithub } from '../server/enterprise-github.mjs';

// A small in-memory repository: each commit holds the policy and its record, and history follows first parents.
const sha1 = value => createHash('sha1').update(value).digest('hex');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const config = { repository: 'team/policy', baseBranch: 'main', policyPath: 'organization.json', profilesDirectory: 'profiles' };
const recordPath = 'organization.record.json';
const people = { author: { login: 'author', id: 7 }, other: { login: 'other', id: 8 } };
const item = 'a'.repeat(64) + '/framework.skill.one';

const policyOf = label => JSON.stringify({ schema: 'urn:aihq:core:organization:0.1.0', id: 'org', label });
const recordOf = (policy, changes = {}) => JSON.stringify({ format: 'aih-workbench-policy-record/1', policy: { id: 'org', path: config.policyPath, sha256: sha256(policy) },
  organization: { name: 'Org', id: 'org', repository: config.repository, accountable: { name: changes.accountable ?? 'Robin' } },
  attribution: { preparedBy: changes.preparedBy ?? people.author }, selection: { organization: 'Org', clients: ['codex'], items: [item], versions: {}, files: [], rules: [], mcp: 'inherit' },
  catalog: { repository: 'https://example.invalid/catalog', commit: 'd'.repeat(40) }, sources: [], evidence: [], notes: [], artifacts: [] });

function repository() {
  const blobs = new Map(), trees = new Map(), commits = new Map(), pulls = new Map();
  let head;
  const push = (changes, { by = people.author, merged } = {}) => {
    const files = new Map(head ? trees.get(commits.get(head).tree) : []);
    for (const [path, text] of Object.entries(changes)) {
      const bytes = Buffer.from(text), sha = sha1('blob ' + bytes.length + '\0' + text);
      blobs.set(sha, { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
      files.set(path, sha);
    }
    const tree = sha1(JSON.stringify([...files]));
    trees.set(tree, files);
    const sha = sha1(JSON.stringify([tree, head, commits.size]));
    commits.set(sha, { tree, parent: head, by });
    if (merged) pulls.set(sha, { number: pulls.size + 1, merged: true, merged_at: 'now', merged_by: people.other, user: merged, base: { ref: 'main', repo: { full_name: config.repository } } });
    return (head = sha);
  };
  const request = async (method, endpoint) => {
    assert.equal(method, 'GET');
    if (endpoint === 'user') return people.other;
    const url = new URL('https://x.invalid' + endpoint.slice(('repos/' + config.repository).length)), path = decodeURIComponent(url.pathname);
    if (path === '/') return { full_name: config.repository, permissions: { push: true } };
    if (path.startsWith('/git/ref/')) return { ref: 'refs/heads/main', object: { type: 'commit', sha: head } };
    if (path.startsWith('/git/commits/')) { const sha = path.slice(13), row = commits.get(sha); return { sha, tree: { sha: row.tree }, parents: row.parent ? [{ sha: row.parent }] : [] }; }
    if (path.startsWith('/git/trees/')) { const sha = path.slice(11); return { sha, tree: [...trees.get(sha)].map(([name, blob]) => ({ path: name, type: 'blob', mode: '100644', sha: blob })) }; }
    if (path.startsWith('/git/blobs/')) return blobs.get(path.slice(11));
    const of = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(path);
    if (of) return pulls.has(of[1]) ? [pulls.get(of[1])] : [];
    if (path.startsWith('/pulls/')) return [...pulls.values()].find(pull => pull.number === Number(path.slice(7)));
    if (path === '/commits') {
      for (let sha = url.searchParams.get('sha'); sha; sha = commits.get(sha).parent) {
        const file = url.searchParams.get('path'), { tree, parent } = commits.get(sha);
        if (trees.get(tree).get(file) !== (parent && trees.get(commits.get(parent).tree).get(file))) return [{ sha }];
      }
      return [];
    }
    throw Error('No route ' + endpoint);
  };
  return { push, request };
}

async function host(t, repo) {
  const github = createEnterpriseGithub({ config, request: repo.request });
  const selection = { organization: 'org', items: [item], clients: ['codex'] };
  github.setPolicyHandlers({ openPolicy: async () => selection, decide: async () => [], recordFacts: async () => ({}), evidenceFor: async () => [{ item, status: 'missing' }] });
  const server = createServer((request, response) => github.handle(request, response, new URL(request.url, 'http://x').pathname));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  return async (route, body) => {
    const response = await fetch(origin + '/api/enterprise/github/' + route, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json' } });
    return { status: response.status, body: await response.json() };
  };
}

test('a record changed after the policy was published is not shown, used or exported', async t => {
  const repo = repository(), call = await host(t, repo), policy = policyOf('one');
  repo.push({ [config.policyPath]: policy, [recordPath]: recordOf(policy) }, { merged: people.author });
  const published = (await call('record')).body;
  assert.deepEqual([published.recordStatus, published.record.organization.accountable.name], ['matches-policy', 'Robin']);
  assert.equal((await call('package', { published: true })).status, 200);
  repo.push({ 'README.md': 'later, unrelated' });
  assert.equal((await call('record')).body.recordStatus, 'matches-policy', 'A commit that changes neither file changes nothing.');
  repo.push({ [recordPath]: recordOf(policy, { accountable: 'Mallory' }) }, { by: people.other });
  const changed = (await call('record')).body;
  assert.deepEqual([changed.recordStatus, changed.record], ['changed-after-publication', null]);
  assert.equal((await call('package', { published: true })).status, 409);
  const explained = (await call('explain', { items: [item], clients: ['codex'] })).body.team;
  assert.deepEqual([explained.recordStatus, explained.owner, explained.preparedBy], ['changed-after-publication', null, null]);
  assert.equal((await call('compare', { items: [item], clients: ['codex'], repositories: ['github.com/a/b'] })).body.recordStatus, 'changed-after-publication');
  const { revisions } = (await call('history')).body;
  assert.deepEqual([revisions[0].recordStatus, revisions[0].record], ['changed-after-publication', null], 'History agrees with the record view.');
  const next = policyOf('two');
  repo.push({ [config.policyPath]: next, [recordPath]: recordOf(next) }, { merged: people.author });
  assert.equal((await call('record')).body.recordStatus, 'matches-policy');
});

test('the preparer is declared unless the merged pull request was opened by the same account', async t => {
  for (const [merged, expected] of [[people.author, 'opened-the-merged-pull-request'], [people.other, 'declared'], [{ login: 'author', id: 9 }, 'declared'], [undefined, 'declared']]) {
    const repo = repository(), call = await host(t, repo), policy = policyOf('one');
    repo.push({ [config.policyPath]: policy, [recordPath]: recordOf(policy) }, { merged });
    assert.deepEqual((await call('record')).body.preparedBy, { login: 'author', status: expected });
    assert.equal((await call('explain', { items: [item], clients: ['codex'] })).body.team.preparedByStatus, expected);
    assert.equal((await call('history')).body.revisions[0].preparedBy.status, expected);
  }
});

test('the published Catalog pins are read before any inputs are matched', async t => {
  const repo = repository();
  const pin = { repository: 'https://example.invalid/catalog', commit: 'e'.repeat(40) };
  repo.push({ [config.policyPath]: JSON.stringify({ sources: { published: [pin, { repository: 1 }, { repository: 'x', commit: 'short' }] } }) });
  assert.deepEqual(await createEnterpriseGithub({ config, request: repo.request }).publishedPins(), [pin]);
});
