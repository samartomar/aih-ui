import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { accessOf, endpointAccess, permitted } from '../server/api-access.mjs';

const root = new URL('../server/', import.meta.url);
const files = readdirSync(root, { recursive: true }).map(String).filter(name => name.endsWith('.mjs') && !name.endsWith('api-access.mjs'));
const text = name => readFileSync(new URL(name.replaceAll('\\', '/'), root), 'utf8');
const github = '/api/enterprise/github/';

// Prefixes that server code matches or builds paths from; their members are enumerated below.
const prefixes = new Set(['/api/', github, '/api/team-entry/', '/api/authoring-', '/api/batch-', '/api/approved-batch-', '/api/readiness-']);

function literals() {
  return new Set(files.flatMap(name => [...text(name).matchAll(/\/api\/[A-Za-z0-9_/-]*/g)].map(([path]) => path)));
}

test('every endpoint named in server code has a declared access', () => {
  const unlisted = [...literals()].filter(path => !prefixes.has(path) && !endpointAccess.has(path));
  assert.deepEqual(unlisted, [], 'Declare who may call each new endpoint in tools/server/api-access.mjs.');
});

test('every route built from a prefix has a declared access', () => {
  const routes = ['enterprise-github.mjs', 'policy-exchange.mjs'].flatMap(name =>
    [...text(name).matchAll(/\['([a-z-]+)', \['(?:GET|POST)'/g)].map(([, route]) => github + route));
  assert.ok(routes.length >= 15, 'The organization repository routes were found.');
  const entry = /const actions = \{([\s\S]*?)\n {2}\};/.exec(text('team-entry.mjs'))[1];
  const actions = [...entry.matchAll(/^ {4}async '?([a-z-]+)'?\(/gm)].map(([, name]) => '/api/team-entry/' + name);
  assert.ok(actions.length >= 6, 'The team entry routes were found.');
  assert.deepEqual([...routes, ...actions].filter(path => !endpointAccess.has(path)), []);
});

test('every endpoint matched by a regular expression has a declared access', () => {
  const found = files.flatMap(name => [...text(name).matchAll(/\\\/api\\\/[^\n]*?\$\//g)].map(([pattern]) => pattern));
  assert.equal(found.length, 2, 'Enumerate the paths of a new endpoint pattern here: ' + found.join(' '));
  const [, kinds, suffixes] = /approved-\(([a-z|]+)\)\(\?:-\(([a-z|-]+)\)\)\?/.exec(found.find(pattern => pattern.includes('approved-(')));
  const paths = kinds.split('|').flatMap(kind => ['', ...suffixes.split('|').map(suffix => '-' + suffix)].map(suffix => '/api/approved-' + kind + suffix));
  assert.equal(paths.length, 18);
  const batch = /approved-batch-\(([a-z|]+)\)/.exec(found.find(pattern => pattern.includes('approved-batch-')))[1].split('|').map(name => '/api/approved-batch-' + name);
  assert.deepEqual([...batch].sort(), ['apply', 'cancel', 'prepare'].map(name => '/api/approved-batch-' + name));
  // A batch is the same member operation over folders of one project: it is declared, and nothing else under its prefix is.
  for (const path of batch) assert.equal(accessOf(path), 'member', path);
  assert.equal(accessOf('/api/approved-batch-other'), 'admin');
  assert.deepEqual([...paths, ...batch].filter(path => !endpointAccess.has(path)), []);
});

test('only the entry endpoints answer without a session', () => {
  assert.deepEqual([...endpointAccess].filter(([, access]) => access === 'entry').map(([path]) => path).sort(),
    ['accept', 'inspect', 'sign-in', 'sign-out', 'state'].map(name => '/api/team-entry/' + name));
  for (const path of ['/api/unlisted', '/api/', '/api/team-entry/unlisted', '/api/approved-enterprise-unlisted']) assert.equal(accessOf(path), 'admin');
});

test('an enterprise session reaches no administrator endpoint and changes nothing through a read endpoint', () => {
  for (const [path, access] of endpointAccess) {
    assert.equal(permitted(path, 'POST', 'enterprise'), access === 'member' || access === 'entry', path);
    assert.equal(permitted(path, 'GET', 'enterprise'), access !== 'admin', path);
    assert.equal(permitted(path, 'POST', 'admin'), true);
  }
  for (const path of ['preview', 'propose', 'recovery', 'status', 'draft', 'package'].map(name => github + name).concat('/api/team-entry/invite',
    '/api/team-entry/invitations', '/api/team-entry/revoke', '/api/workbench-settings/mode', '/api/authoring-edit', '/api/unlisted')) assert.equal(permitted(path, 'POST', 'enterprise'), false, path);
  assert.equal(permitted('/api/unlisted', 'GET', 'enterprise'), false);
  // The route itself limits a member to the set the published policy names (catalog-sets.test.mjs).
  assert.equal(accessOf('/api/catalog-sets/select'), 'member');
  for (const method of ['PUT', 'DELETE', 'HEAD', 'OPTIONS']) assert.equal(permitted('/api/packages', method, 'enterprise'), false);
});
