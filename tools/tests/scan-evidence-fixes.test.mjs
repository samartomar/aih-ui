import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { advisoryEndpoint } from '../service/scan-advisories.mjs';
import { readSignerList } from '../service/signer-list.mjs';
import { matchSummaries } from '../service/self-scan-match.mjs';
import { retainedAssociations, runNameOf } from '../service/source-association.mjs';
import { checkRefs, commandArguments, resourceLimitReason } from '../service/scan-run.mjs';
import { targetList } from '../service/repository-scan.mjs';
import { associationFacts, checkedAssociation, chooseAssociation, evidenceStatement } from '../../src/approved/own-source-evidence.js';

const file = (path, sha, mode = '100644') => ({ path, mode, sha256: sha.repeat(64) });
const key = 'git-sha1:' + '9'.repeat(40);

test('the advisory service must be https unless it is loopback, and its origin is stated', () => {
  const was = process.env.AIH_APPROVED_ADVISORY_ENDPOINT;
  try {
    delete process.env.AIH_APPROVED_ADVISORY_ENDPOINT;
    assert.deepEqual(advisoryEndpoint(), {});
    process.env.AIH_APPROVED_ADVISORY_ENDPOINT = 'https://advisories.example.org/v1';
    assert.deepEqual(advisoryEndpoint(), { endpoint: 'https://advisories.example.org/v1', origin: 'https://advisories.example.org' });
    process.env.AIH_APPROVED_ADVISORY_ENDPOINT = 'http://127.0.0.1:8123';
    assert.equal(advisoryEndpoint().origin, 'http://127.0.0.1:8123');
    for (const value of ['http://advisories.example.org', 'ftp://x', 'https://user:pw@x.example', 'not a url']) {
      process.env.AIH_APPROVED_ADVISORY_ENDPOINT = value;
      assert.ok(advisoryEndpoint().refused, value);
      assert.equal(advisoryEndpoint().endpoint, undefined, value);
    }
  } finally { if (was === undefined) delete process.env.AIH_APPROVED_ADVISORY_ENDPOINT; else process.env.AIH_APPROVED_ADVISORY_ENDPOINT = was; }
});

test('the signer list used for a verdict is named by source and digest', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'aih-signers-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const read = async path => (await import('node:fs/promises')).readFile(path);
  const defaults = async () => [{ identity: 'default', issuer: 'i', subject: 's' }];
  const standard = await readSignerList({ path: undefined, read, defaults });
  assert.equal(standard.source, 'default');
  assert.match(standard.listSha256, /^[a-f0-9]{64}$/);
  assert.equal(standard.signerCount, 1);
  const path = join(folder, 'signers.json');
  await writeFile(path, JSON.stringify([{ identity: 'a', issuer: 'b', subject: 'c' }, { identity: 'd', issuer: 'e', subject: 'f' }]));
  const own = await readSignerList({ path, read, defaults });
  assert.equal(own.source, 'configured');
  assert.equal(own.signerCount, 2);
  assert.notEqual(own.listSha256, standard.listSha256);
  await writeFile(path, 'not json');
  const broken = await readSignerList({ path, read, defaults });
  assert.deepEqual(broken.signers, []);
  assert.ok(broken.problem);
  assert.match(broken.listSha256, /^[a-f0-9]{64}$/);
});

test('a summary that lists only some of a folder is not matched to it', () => {
  const repo = [file('LICENSE', 'a'), file('skill/SKILL.md', 'b'), file('skill/notes.md', 'c')];
  const [one] = matchSummaries([{ scanKey: key, files: [{ path: 'LICENSE', mode: '100644', sha256: 'a'.repeat(64) }] }], repo);
  assert.equal(one.matched, false);
  assert.equal(one.exactFolder, false);
  assert.match(one.reason, /1 of the 3 files/);
  const [whole] = matchSummaries([{ scanKey: key, files: repo.map(row => ({ ...row })) }], repo);
  assert.equal(whole.matched, true);
  assert.equal(whole.exactFolder, true);
});

test('a retained run names itself by its last folder on either separator and never authenticates', () => {
  assert.equal(runNameOf('C:\\state\\scan-output\\11111111-2222-4333-8444-555555555555'), '11111111-2222-4333-8444-555555555555');
  assert.equal(runNameOf('/state/scan-output/abc'), 'abc');
  const whole = { scanKey: key, matched: true, exactFolder: true, folder: 'sub', files: 1, repoFiles: 1 };
  const rows = retainedAssociations([{ ...whole, folder: '.', files: 3, repoFiles: 3 }, whole, { ...whole, repoFiles: 4 }, { scanKey: key, matched: false }], 'C:\\state\\scan-output\\run-1');
  assert.equal(rows.length, 2, 'a result for a folder that is the whole source counts; one for part of the source does not');
  assert.equal(rows[0].run, 'run-1');
  assert.equal(rows[0].authenticated, false);
});

test('one ref covers a whole Git run, and a target without it is refused rather than scanned at it', () => {
  const git = ref => ({ type: 'git', repo: 'https://github.com/o/r', ...(ref ? { ref } : {}) });
  assert.throws(() => checkRefs([git('v1'), { ...git(), repo: 'https://github.com/c/d' }]), /one Git ref/);
  assert.throws(() => checkRefs([git('v1'), git('v2')]), /one Git ref/);
  assert.throws(() => checkRefs([git('v1'), { type: 'npm', package: 'x', version: '1.0.0' }]), /only to Git/);
  assert.throws(() => commandArguments([git('v1'), { ...git(), repo: 'https://github.com/c/d' }], {}), /one Git ref/);
  assert.doesNotThrow(() => checkRefs([git(), { ...git(), repo: 'https://github.com/c/d' }, { type: 'npm', package: 'x', version: '1.0.0' }]));
  assert.deepEqual(commandArguments([git('v1'), { ...git('v1'), repo: 'https://github.com/c/d' }], {}), ['https://github.com/o/r', 'https://github.com/c/d', '--ref', 'v1']);
});

test('values that begin with a dash never reach the command', () => {
  const git = { type: 'git', repo: 'https://github.com/o/r' };
  assert.throws(() => commandArguments([{ ...git, ref: '--help' }], {}), /dash/);
  assert.throws(() => commandArguments([git], { kinds: ['--out=x'] }), /dash/);
  assert.throws(() => commandArguments([git], { tools: ['-x'] }), /dash/);
  assert.throws(() => commandArguments([{ type: 'npm', package: '-x', version: '1.0.0' }], {}), /dash/);
});

test('scoped npm packages are accepted and malformed names are not', async () => {
  const [scoped] = await targetList([{ type: 'npm', package: '@scope/pkg', version: '1.2.3' }], '/');
  assert.deepEqual(scoped, { type: 'npm', package: '@scope/pkg', version: '1.2.3' });
  await targetList([{ type: 'npm', package: 'plain-pkg', version: '1.0.0' }], '/');
  for (const name of ['-x', '@scope', '@/pkg', 'a b', 'UPPER', 'x@1', '@scope/pkg/extra']) {
    await assert.rejects(targetList([{ type: 'npm', package: name, version: '1.0.0' }], '/'), /package name/, name);
  }
});

test('only Scan limit codes are called resource limits', () => {
  for (const code of ['no-files', 'unreadable-items', 'unsupported-files']) assert.equal(resourceLimitReason(code), false, code);
  for (const code of ['source-size', 'file-size', 'files', 'depth', 'path-length']) assert.equal(resourceLimitReason(code), true, code);
});

const association = { scanKey: key, origin: 'retained', folder: '.', exactFolder: true, matched: true, coversSource: true, files: 1, repoFiles: 1, run: 'run-1', signature: 'unsigned local run', label: 'CLEAN', coverage: 'complete' };

test('an unsigned local run is never called authenticated', () => {
  const result = { associations: [association], reference: { found: true, matched: true, authenticated: false, origin: 'retained', scanKey: key, signature: 'unsigned local run' } };
  assert.equal(chooseAssociation(result, 'run-1').evidence, 'matched-unsigned');
  const said = evidenceStatement(result, 'run-1');
  assert.doesNotMatch(said, /^Authenticated/);
  assert.match(said, /unsigned local run/);
  const published = { associations: [{ ...association, origin: 'published', signature: 'valid · signer not trusted' }],
    reference: { found: true, matched: true, authenticated: false, origin: 'published', scanKey: key, signature: 'valid · signer not trusted' } };
  assert.equal(chooseAssociation(published, 'x').evidence, 'matched-unauthenticated');
  const trusted = { associations: [{ ...association, origin: 'published' }], reference: { found: true, matched: true, authenticated: true, origin: 'published', scanKey: key, signature: 'valid · trusted signer' } };
  assert.equal(chooseAssociation(trusted, 'x').evidence, 'authenticated');
  assert.match(evidenceStatement(trusted, 'x'), /^Authenticated/);
});

test('a result that covers only part of the source is never chosen', () => {
  assert.equal(chooseAssociation({ associations: [{ ...association, exactFolder: false }] }, ''), null);
  assert.equal(chooseAssociation({ associations: [{ ...association, coversSource: false }] }, ''), null);
});

test('a claim read from an opened file is labelled as recorded, not repeated as fact', () => {
  const forged = { scanKey: key, origin: 'published', folder: '.', signature: 'valid · trusted signer', evidence: 'authenticated', summarySha256: 'a'.repeat(64) };
  const read = checkedAssociation(forged);
  assert.equal(read.evidence, 'recorded');
  assert.match(read.signature, /^Recorded in the file, not rechecked here/);
  assert.deepEqual(checkedAssociation(read).signature, read.signature, 'labelling twice changes nothing');
  assert.match(associationFacts({ artifactKind: 'skill', association: read }).find(([name]) => name === 'Evidence reference')[1], /not rechecked/);
  // What this page obtained from the host itself keeps its claim until it is edited.
  const result = { associations: [{ ...association, origin: 'published', summarySha256: 'b'.repeat(64) }],
    reference: { found: true, matched: true, authenticated: true, origin: 'published', scanKey: key, signature: 'unsigned local run' } };
  const chosen = chooseAssociation(result, 'x');
  assert.equal(checkedAssociation(chosen).evidence, 'authenticated');
  assert.equal(checkedAssociation({ ...chosen, signature: 'valid · trusted signer' }).evidence, 'recorded');
});
