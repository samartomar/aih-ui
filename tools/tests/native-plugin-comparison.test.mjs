import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { nativeClientPanel } from '../../src/approved/native-client.js';
import { projectPreparation } from '../../src/approved/project-review.js';
import { projectNativeObservation } from '../server/project-native.mjs';
import { button, labelled, page, settle } from './page-stub.mjs';

const clients = [{ id: 'claude-code', name: 'Claude Code' }];
const check = 'Check native client loading';
const programSha256 = 'a'.repeat(64);

async function fixture(t, {
  memberState = 'matching', version = '1.2.3', manifestState = 'matching', manifestVersion = '1.2.3',
  probes = '1', observation = 'complete', reports = 1, programFields = ['path', 'sha256'],
} = {}) {
  const base = await mkdtemp(join(tmpdir(), 'aih-native-comparison-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, 'project');
  const folder = join(project, 'plugins', 'example');
  const manifestPath = 'plugins/example/.claude-plugin/plugin.json';
  await mkdir(dirname(join(project, manifestPath)), { recursive: true });
  await writeFile(join(project, manifestPath), JSON.stringify({ name: 'example', version: manifestVersion }));
  await writeFile(join(folder, 'README.md'), 'An installed plugin\n');

  // This public Core export returns fixture evidence. It never starts a program.
  const packageRoot = join(base, 'node_modules', '@aihq', 'core');
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, 'package.json'), JSON.stringify({
    name: '@aihq/core', version: '0.0.0-test', exports: { './harness/runtime': './runtime.mjs' },
  }));
  const program = {
    ...(programFields.includes('path') && { path: join(base, 'fake-client') }),
    ...(programFields.includes('sha256') && { sha256: programSha256 }),
  };
  const plugins = Array.from({ length: reports }, () => ({ path: folder, source: 'example@fixture', name: 'example', version }));
  const readback = { status: 'observed', client: program, scope: 'plugin-control-readback', hooks: 'disabled', mcp: 'disabled',
    modelTurnRequested: false, plugins };
  await writeFile(join(packageRoot, 'runtime.mjs'), 'export const observeClaudePlugins = async () => (' + JSON.stringify(readback) + ');');
  const core = { list: async () => ({
    status: 'ok', observation, entries: [{ managementId: 'example-install', clis: ['claude-code'],
      members: [{ path: manifestPath, state: manifestState }, { path: 'plugins/example/README.md', state: memberState }] }],
  }) };

  const oldProbes = process.env.AIH_CLIENT_PROBES;
  process.env.AIH_CLIENT_PROBES = probes;
  t.after(() => {
    if (oldProbes === undefined) delete process.env.AIH_CLIENT_PROBES;
    else process.env.AIH_CLIENT_PROBES = oldProbes;
  });
  const { signal } = page();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/approved-personal') return { json: async () => ({ status: 'configured', project }) };
    assert.equal(url, '/api/approved-personal-observe-native');
    const { client, binding } = JSON.parse(options.body);
    assert.equal(binding, project);
    const result = await projectNativeObservation({ consumer: base, core, harness: {}, inventoryProject: project, client });
    requests.push(result);
    return { json: async () => result };
  });
  const api = { role: 'individual', signal, draft: { items: [] }, data: { clients } };
  const preview = document.createElement('div');
  projectPreparation(preview, api, [], clients);
  const diagnostics = nativeClientPanel(api);
  await settle();
  labelled(preview, 'Use this project folder').tick();
  for (const view of [preview, diagnostics]) {
    assert.equal(button(view, check).disabled, false);
    button(view, check).click();
  }
  for (const view of [preview, diagnostics]) {
    // Wait for the real host adapter's filesystem reads and the public check to finish.
    for (let i = 0; i < 100 && !view.textContent.includes('Native client check finished.'); i++) await settle();
    assert.match(view.textContent, /Native client check finished\./);
  }
  assert.equal(requests.length, 2);
  return { preview, diagnostics, requests, program };
}

function fact(view, label) {
  return view.querySelectorAll('dt').find(term => term.textContent === label)?.parent.querySelector('dd').textContent;
}

test('Preview and Diagnostics show when the plugin and installed files match', async t => {
  const { preview, diagnostics, requests, program } = await fixture(t);
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'Matches the recorded plugin and unchanged installed files.');
    assert.equal(fact(view, 'Loaded version'), '1.2.3');
    assert.equal(fact(view, 'Program path'), program.path);
    assert.equal(fact(view, 'Program SHA-256'), programSha256);
    assert.match(view.textContent, /They do not prove which program it is\./);
  }
  for (const result of requests) {
    assert.equal(result.managedPlugins[0].comparison, 'matches');
    assert.deepEqual(result.program, program);
  }
});

test('a changed installed file differs even when the client reports the expected version', async t => {
  const { preview, diagnostics, requests } = await fixture(t, { memberState: 'changed-by-you' });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'The installed files or reported plugin differ from the recorded plugin.');
    assert.equal(fact(view, 'Loaded version'), '1.2.3');
    assert.match(fact(view, 'Installed file states'), /1 changed/);
  }
  for (const result of requests) assert.equal(result.managedPlugins[0].comparison, 'differs');
});

test('another version is shown when the same plugin is reported from its unchanged installed folder', async t => {
  const { preview, diagnostics, requests } = await fixture(t, { version: '9.0.0' });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'The client reported loading another version.');
    assert.equal(fact(view, 'Loaded version'), '9.0.0');
    assert.equal(fact(view, 'Expected plugin'), 'example 1.2.3');
  }
  for (const result of requests) assert.equal(result.managedPlugins[0].comparison, 'another-version');
});

test('the reported version is still shown when the changed manifest cannot establish the expected version', async t => {
  const { preview, diagnostics, requests } = await fixture(t, { manifestState: 'changed-by-you', manifestVersion: '9.0.0', version: '9.0.0' });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Loaded version'), '9.0.0');
    assert.equal(fact(view, 'Expected plugin'), undefined);
    assert.match(fact(view, 'Comparison detail'), /manifest differs from what Core recorded/);
  }
  for (const result of requests) assert.equal(result.managedPlugins[0].comparison, 'differs');
});

test('a blank reported version stays unreported instead of falling back to the manifest', async t => {
  const { preview, diagnostics } = await fixture(t, { version: '' });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'Not observed.');
    assert.equal(fact(view, 'Loaded version'), 'Not reported');
  }
});

test('an incomplete installed-file observation does not establish a match', async t => {
  const { preview, diagnostics } = await fixture(t, { observation: 'partial' });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'Not observed.');
    assert.equal(fact(view, 'Loaded version'), '1.2.3');
    assert.equal(fact(view, 'Comparison detail'), 'Core did not verify all installed plugin files.');
  }
});

test('multiple reports from the same installed folder leave the loaded version unconfirmed', async t => {
  const { preview, diagnostics } = await fixture(t, { reports: 2 });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'Not observed.');
    assert.equal(fact(view, 'Loaded version'), 'Not reported');
    assert.equal(fact(view, 'Comparison detail'), 'More than one plugin was reported from the installed folder.');
  }
});

test('a disabled probe reports its reason and leaves comparison and program evidence unknown', async t => {
  const { preview, diagnostics, requests } = await fixture(t, { probes: '0' });
  for (const view of [preview, diagnostics]) {
    assert.equal(fact(view, 'Comparison'), 'Not observed.');
    assert.equal(fact(view, 'Loaded version'), 'Not reported');
    assert.equal(fact(view, 'Program path'), undefined);
    assert.equal(fact(view, 'Program SHA-256'), undefined);
    assert.match(view.textContent, /This host does not start installed clients\./);
  }
  for (const result of requests) assert.equal(result.code, 'CLIENT_PROBES_OFF');
});

for (const [field, label] of [['path', 'path'], ['sha256', 'SHA-256']]) {
  test('partial program evidence reports only the ' + label, async t => {
    const { preview, diagnostics, program } = await fixture(t, { programFields: [field] });
    for (const view of [preview, diagnostics]) {
      assert.equal(fact(view, 'Program path'), program.path);
      assert.equal(fact(view, 'Program SHA-256'), program.sha256);
      assert.ok(view.textContent.includes('The ' + label + ' alone does not prove which program it is.'));
      assert.doesNotMatch(view.textContent, /The path and SHA-256 identify/);
    }
  });
}
