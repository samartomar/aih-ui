import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { signerName, verificationRows } from '../../src/approved/scan-trust.js';
import { installConsumer } from '../packages.mjs';
import { readTrustRoot, verifyWithRoot } from '../service/trust-root.mjs';

const tree = join(import.meta.dirname, '../..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const published = JSON.parse(await readFile(new URL('./fixtures/published-scan-assessment.json', import.meta.url), 'utf8'));
const summary = Buffer.from(published.summary, 'base64'), bundle = Buffer.from(published.bundle, 'base64');
const { scanKey } = JSON.parse(summary);
const SETTING = 'AIH_APPROVED_SCAN_TRUST_ROOT';

/** A folder laid out like the Workbench's consumer, with one saved assessment and the given Scan package. */
async function consumer(t, installScan) {
  const root = await mkdtemp(join(tmpdir(), 'aih-trust-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stub = async (name, exports) => {
    const folder = join(root, 'node_modules/@aihq', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: '@aihq/' + name, type: 'module',
      exports: Object.fromEntries(Object.keys(exports).map(key => ['./' + key, './' + key + '.js'])) }));
    for (const [key, text] of Object.entries(exports)) await writeFile(join(folder, key + '.js'), text);
  };
  await installScan(root, stub);
  await cp(join(tree, 'tools/service'), join(root, 'service'), { recursive: true });
  await cp(join(tree, 'tools/consumer/primitives.mjs'), join(root, 'consumer/primitives.mjs'));
  await stub('catalog', { contracts: 'export const formats = {};', reader: 'export const readContent = undefined;' });
  await stub('core', { contracts: '', harness: '' });
  const saved = join(root, 'saved', scanKey.replace(':', '-'));
  await mkdir(saved, { recursive: true });
  await writeFile(join(saved, 'summary.json'), summary);
  await writeFile(join(saved, 'summary.sigstore'), bundle);
  await writeFile(join(root, 'run.mjs'), [
    'const request = JSON.parse(process.argv[2]);',
    'const { approvedEvidence } = await import("./service/approved-source.mjs");',
    'const { sourceAssociation } = await import("./service/source-association.mjs");',
    'const answer = request.association ? await sourceAssociation(request.association)',
    '  : request.policy ? await (await import("./service/input-identities.mjs")).policyEvidence({ items: [{ id: "item", scanKey: request.scanKey }] }) : await approvedEvidence({ itemId: "item", ...request });',
    'process.stdout.write(JSON.stringify(answer));'].join('\n'));
  return {
    root,
    async read(settings = {}, request = {}) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AIH_APPROVED_')));
      const { stdout } = await promisify(execFile)(process.execPath, [join(root, 'run.mjs'), JSON.stringify({ scanKey, ...request })],
        { cwd: root, env: { ...env, AIH_APPROVED_SCAN_SUMMARIES: join(root, 'saved'), ...settings }, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      return JSON.parse(stdout);
    },
    async file(name, bytes) { const path = join(root, name); await writeFile(path, bytes); return path; },
  };
}

// A Scan stand-in: valid under the root it ships ("shipped"), or under a supplied root with that text.
const stubScan = (root, stub) => stub('scan', {
  contracts: 'export const defaultSigners = [{ identity: "default", issuer: "i", subject: "s" }];',
  read: [
    'const refused = (status, reason) => ({ status, reason, verified: false, withdrawn: false, signer: null });',
    'export const readSummary = bytes => ({ status: "ok", summary: JSON.parse(Buffer.from(bytes)) });',
    'export const matchScan = async assessment => ({ status: "ok", matches: true, signer: assessment.signer ?? null });',
    'export async function verifySummary(bytes, bundle, signers, options) {',
    '  const supplied = options?.trustedRoot;',
    '  if (supplied === null) return refused("refused", "trust-data-unavailable");',
    '  const text = supplied === undefined ? "shipped" : Buffer.from(supplied).toString();',
    '  if (text === "malformed") return refused("invalid", "trusted-root");',
    '  if (text !== "shipped") return refused("refused", "invalid-signature");',
    '  return { status: "ok", verified: true, withdrawn: false, signedAt: [], withdrawals: [], summary: JSON.parse(Buffer.from(bytes)),',
    '    signer: { identity: "default", trusted: signers === undefined, issuer: "i", subject: "s" } };',
    '}'].join('\n'),
});

function nothingTrusted(evidence) {
  assert.notEqual(evidence.verification.verified, true);
  assert.notEqual(evidence.verification.signer?.trusted, true);
  assert.equal(evidence.authentication, 'not-verified');
  assert.equal(evidence.verification.trust.root.source, 'configured');
}

test('without the setting the evidence and the page name no trust root', async t => {
  const host = await consumer(t, stubScan);
  const evidence = await host.read();
  assert.equal(evidence.authentication, 'verified');
  assert.deepEqual(Object.keys(evidence.verification.trust).sort(), ['listSha256', 'signerCount', 'source']);
  const rows = verificationRows(evidence);
  assert.ok(!rows.some(([name]) => name.startsWith('Trust root')));
  assert.equal(rows.at(-1)[1], 'Trusted · matches the default Scan publisher list as default');
});

test('the operator’s root is the only root, is named by its digest and never becomes authentication elsewhere', async t => {
  const host = await consumer(t, stubScan);
  const root = await host.file('root.json', 'shipped');
  const evidence = await host.read({ [SETTING]: root });
  assert.equal(evidence.verification.verified, true);
  assert.equal(evidence.verification.signer.trusted, true);
  assert.deepEqual(evidence.verification.trust.root, { source: 'configured', sha256: sha256('shipped') });
  assert.deepEqual([evidence.verification.trust.source, evidence.verification.trust.signerCount], ['default', 1], 'the signer list is untouched');
  assert.equal(evidence.authentication, 'not-verified');
  const rows = Object.fromEntries(verificationRows(evidence));
  assert.match(rows['Trust root'], /operator\. It replaces Scan’s default trust root/);
  assert.equal(rows['Trust root SHA-256'], sha256('shipped'));
  assert.match(rows['Configured signer trust'], /under the configured trust root$/);

  assert.equal(rows['Signer identity'], 'i · s (under the configured trust root)');
  assert.equal(Object.fromEntries(verificationRows(await host.read()))['Signer identity'], 'i · s');
  assert.equal(signerName('aihq-scan-production', evidence.verification.trust.root), 'aihq-scan-production (under the configured trust root)');
  assert.equal(signerName('aihq-scan-production', undefined), 'aihq-scan-production');
  assert.equal(signerName(undefined, evidence.verification.trust.root), undefined);

  const association = { files: evidence.assessment.summary.files.map(({ path, mode, sha256: digest }) => ({ path, mode, sha256: digest })), outDirs: [], reference: scanKey };
  assert.equal((await host.read({}, { association })).reference.authenticated, true);
  const { reference } = await host.read({ [SETTING]: root }, { association });
  assert.equal(reference.authenticated, false);
  assert.match(reference.signature, /, under the trust root configured for this Workbench$/);

  const [plain] = (await host.read({}, { policy: true })).evidence;
  assert.deepEqual([plain.trusted, plain.publisher, plain.authentication], [true, 's', 'verified']);
  const [recorded] = (await host.read({ [SETTING]: root }, { policy: true })).evidence;
  assert.deepEqual([recorded.trusted, recorded.publisher, recorded.authentication, recorded.signerTrust.root.sha256], [false, null, 'not-verified', sha256('shipped')]);

  const action = { kind: 'match', sha256: evidence.sha256, files: [] };
  assert.equal((await host.read({}, { action })).trustRoot, undefined);
  assert.equal((await host.read({ [SETTING]: root }, { action })).trustRoot.sha256, sha256('shipped'));

  const other = await host.read({ [SETTING]: await host.file('other.json', 'another root') });
  nothingTrusted(other);
  assert.equal(other.verification.reason, 'invalid-signature');
  assert.equal(other.verification.trust.root.problem, undefined);
});

test('a setting that cannot be used checks nothing, and a request cannot set it', async t => {
  const host = await consumer(t, stubScan);
  await host.file('root.json', 'shipped');
  const large = await host.file('large.json', Buffer.alloc(256 * 1024 + 1, 32));
  const malformed = await host.file('malformed.json', 'malformed');
  for (const value of ['', ' ', 'root.json', './root.json', join(host.root, 'absent.json'), host.root, large, malformed]) {
    const evidence = await host.read({ [SETTING]: value });
    nothingTrusted(evidence);
    assert.ok(evidence.verification.trust.root.problem, value);
    const rows = Object.fromEntries(verificationRows(evidence));
    assert.match(rows['Signature validity'], /^Not checked/);
    assert.match(rows['Trust root'], /not used instead, so nothing is trusted/);
    const match = await host.read({ [SETTING]: value }, { action: { kind: 'match', sha256: evidence.sha256, files: [] } });
    assert.equal(match.signer, null);
    assert.deepEqual(match.trustRoot, evidence.verification.trust.root);
  }
  assert.match((await host.read({ [SETTING]: malformed })).verification.trust.root.problem, /Scan refused .*invalid · trusted-root/);
  const asked = await host.read({}, { trustRoot: malformed, trustedRoot: malformed, options: { trustedRoot: null } });
  assert.equal(asked.authentication, 'verified');
  assert.equal(asked.verification.trust.root, undefined);
});

test('a Scan that ignores the option trusts nobody, and the withdrawals are checked under the same root', async () => {
  const root = await readTrustRoot({ path: join(tmpdir(), 'root.json'), read: async () => Buffer.from('r') });
  const ignoring = { verifySummary: async () => ({ status: 'ok', verified: true, signer: { trusted: true } }) };
  const answer = await verifyWithRoot(ignoring, root, { bytes: summary, signature: bundle });
  assert.equal(answer.result.status, 'refused');
  assert.match(answer.note.problem, /does not check against a configured trust root/);
  const calls = [];
  const scan = { verifySummary: async (...call) => { calls.push(call); return { status: 'refused', reason: 'invalid-signature' }; } };
  const options = { withdrawn: [Buffer.from('w')], withdrawnBundle: [Buffer.from('b')] };
  await verifyWithRoot(scan, root, { bytes: summary, signature: bundle, signers: [], options });
  assert.deepEqual(calls.at(-1)[3], { ...options, trustedRoot: Buffer.from('r') });
});

test('a withdrawal that cannot be read takes the trust away and is named as the reason', async t => {
  const host = await consumer(t, stubScan);
  const folder = join(host.root, 'withdrawals', scanKey.replace(':', '-'), 'one');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'withdrawn.json'), '{}');
  const setting = { AIH_APPROVED_SCAN_WITHDRAWALS: join(host.root, 'withdrawals') };
  for (const settings of [setting, { ...setting, [SETTING]: await host.file('root.json', 'shipped') }]) {
    const evidence = await host.read(settings);
    assert.deepEqual([evidence.verification.withdrawalUnreadable, evidence.verification.signer.trusted, evidence.authentication], [true, false, 'not-verified']);
    assert.equal(Object.fromEntries(verificationRows(evidence))['Configured signer trust'], 'Not trusted · a configured withdrawal could not be read');
    assert.equal((await host.read(settings, { action: { kind: 'match', sha256: evidence.sha256, files: [] } })).signer, null);
  }
  await writeFile(join(folder, 'withdrawn.sigstore'), '{}');
  assert.equal('withdrawalUnreadable' in (await host.read(setting)).verification, false);
});

// The real package, when its archive is supplied the way it is to the preview.
test('the packed @aihq/scan checks a published signature only against the configured root', { skip: process.env.SCAN_TGZ ? false : 'SCAN_TGZ names no Scan archive' }, async t => {
  const host = await consumer(t, async root => {
    installConsumer({ consumerDir: root, packages: [{ name: 'scan', tarball: process.env.SCAN_TGZ }], log() {}, extraFiles: {} });
  });
  const plain = await host.read();
  assert.deepEqual([plain.verification.verified, plain.verification.signer?.trusted, plain.authentication], [true, true, 'verified'], JSON.stringify(plain.verification));
  const shipped = await readFile(join(host.root, 'node_modules/@aihq/scan/trust/sigstore-trusted-root.json'));
  const same = await host.read({ [SETTING]: await host.file('shipped.json', shipped) });
  assert.deepEqual([same.verification.verified, same.verification.signer?.trusted, same.verification.trust.root, same.authentication],
    [true, true, { source: 'configured', sha256: sha256(shipped) }, 'not-verified']);
  const changed = async (name, edit) => {
    const value = JSON.parse(shipped);
    edit(value);
    const evidence = await host.read({ [SETTING]: await host.file(name + '.json', JSON.stringify(value)) });
    nothingTrusted(evidence);
    return evidence.verification;
  };
  const log = await changed('log', value => { for (const entry of value.tlogs) entry.logId.keyId = Buffer.alloc(32, 7).toString('base64'); });
  assert.equal(log.trust.root.problem, undefined, 'a usable root that does not vouch for this signature is not a broken setting');
  assert.equal(log.reason, 'invalid-signature');
  for (const [name, edit, said] of [['authority', value => { value.certificateAuthorities = []; }, 'refused · trust-data-unavailable'],
    ['media', value => { value.mediaType = 'application/json'; }, 'invalid · trusted-root']]) {
    assert.equal((await changed(name, edit)).trust.root.problem, 'Scan refused the configured trust root (' + said + ')');
  }
  for (const value of ['shipped.json', join(host.root, 'absent.json'), await host.file('text.json', 'not json'), await host.file('large.json', Buffer.alloc(300 * 1024, 32))]) {
    const evidence = await host.read({ [SETTING]: value });
    nothingTrusted(evidence);
    assert.ok(evidence.verification.trust.root.problem, value);
  }
});
