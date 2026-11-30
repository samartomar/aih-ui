import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandArguments, resourceLimitReason } from '../service/scan-run.mjs';
import { denominators } from '../service/scan-coverage.mjs';
import { matchSummaries } from '../service/self-scan-match.mjs';
import { referencedKey } from '../service/source-association.mjs';
import { reviewedRequest } from '../server/scan-runs.mjs';

const key = character => 'git-sha1:' + character.repeat(40);
const file = (path, sha, mode = '100644') => ({ path, mode, sha256: sha.repeat(64).slice(0, 64) });

test('several targets become command arguments without a shell and one Git ref', () => {
  const args = commandArguments([{ type: 'folder', path: 'C:/a' }, { type: 'npm', package: 'x', version: '1.0.0' }, { type: 'git', repo: 'https://github.com/o/r' }],
    { kinds: ['skill'], tools: [], mode: 'ai', origin: 'local' });
  assert.deepEqual(args, ['C:/a', 'npm:x@1.0.0', 'https://github.com/o/r', '--kinds', 'skill', '--mode', 'ai', '--origin', 'local']);
  // The command takes one --ref for the whole run and refuses it for a target that is not Git.
  assert.deepEqual(commandArguments([{ type: 'git', repo: 'https://github.com/o/r', ref: 'main' }, { type: 'git', repo: 'https://gitlab.com/o/s', ref: 'main' }], {}),
    ['https://github.com/o/r', 'https://gitlab.com/o/s', '--ref', 'main']);
  assert.throws(() => commandArguments([{ type: 'git', repo: 'https://github.com/o/r', ref: 'a' }, { type: 'git', repo: 'https://gitlab.com/o/r', ref: 'b' }], {}), /one Git ref/);
  assert.throws(() => commandArguments([{ type: 'git', repo: 'file:///x' }], {}));
  assert.throws(() => commandArguments([], {}));
});

test('size and count refusals are resource limits, other refusals are not', () => {
  assert.equal(resourceLimitReason('file-size'), true);
  assert.equal(resourceLimitReason('source-unavailable'), false);
  assert.equal(resourceLimitReason('link'), false);
});

test('coverage counts item, edition, bundle and plugin keys as separate groups', () => {
  const groups = denominators({ items: [{ id: 'a', scanKey: key('1'), editions: { cli: { scanKey: key('2') } } }, { id: 'b', scanKey: key('2') }],
    bundles: [{ id: 'bun', scanKey: key('3') }], plugins: [{ id: 'p', scanKey: key('4'), folderScanKey: key('5') }] });
  assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([name, map]) => [name, map.size])), { item: 2, edition: 1, bundle: 1, plugin: 2 });
  assert.deepEqual(groups.item.get(key('2')), ['b']);
  assert.deepEqual(groups.edition.get(key('2')), ['a · cli']);
});

test('a summary matches a revision only when every listed file has the same bytes and mode', () => {
  const repo = [file('skills/x/SKILL.md', 'a'), file('skills/x/notes.md', 'b'), file('README.md', 'c'), file('bin/run', 'd', '100755')];
  const summary = { scanKey: key('9'), label: 'CAUTION', coverage: 'complete', files: [{ path: 'SKILL.md', mode: '100644', sha256: 'a'.repeat(64) }, { path: 'notes.md', mode: '100644', sha256: 'b'.repeat(64) }] };
  const [match] = matchSummaries([summary], repo);
  assert.equal(match.matched, true);
  assert.equal(match.folder, 'skills/x');
  assert.equal(match.exactFolder, true);
  const changed = matchSummaries([{ ...summary, files: [summary.files[0], { ...summary.files[1], sha256: 'e'.repeat(64) }] }], repo)[0];
  assert.equal(changed.matched, false);
  assert.match(changed.reason, /1 of 2 files match/);
  const mode = matchSummaries([{ ...summary, files: [{ path: 'run', mode: '100644', sha256: 'd'.repeat(64) }] }], repo)[0];
  assert.equal(mode.matched, false);
  assert.equal(matchSummaries([{ ...summary, files: [] }], repo)[0].matched, false);
});

test('an evidence reference authenticates only when it names a scan key', () => {
  assert.equal(referencedKey('Scan ' + key('a') + ' reviewed'), key('a'));
  assert.equal(referencedKey('ticket 4411'), undefined);
});

test('the browser can only ask for the descriptors Scan host understands', () => {
  const request = reviewedRequest({ targets: [{ type: 'folder', path: 'C:/y' }], mode: 'ai', aiConsent: true, kinds: ['skill', 7], tools: [] });
  assert.deepEqual(Object.keys(request).sort(), ['aiConsent', 'kinds', 'mode', 'targets', 'tools']);
  assert.deepEqual(request.kinds, ['skill']);
  assert.deepEqual(request.targets, [{ type: 'folder', path: 'C:/y' }]);
  assert.equal(reviewedRequest({ folder: 'C:/x', mode: 'other' }).mode, 'static');
  const refused = value => assert.throws(() => reviewedRequest(value), error => error.requestRefusal === true, JSON.stringify(value));
  refused({ folder: 'C:/x', outDir: 'C:/elsewhere' });
  refused({ folder: 'C:/x', targets: [{ type: 'folder', path: 'C:/y' }] });
  refused({ items: [{ path: 'C:/p' }], targets: [{ type: 'folder', path: 'C:/outside' }] });
  refused({ items: [], folder: 'C:/outside' });
  refused({ items: [] });
  refused({ targets: [] });
  refused({ mode: 'static' });
  refused({ targets: [{ type: 'folder', path: 'C:/y', command: 'rm' }] });
});
