import assert from 'node:assert/strict';
import test from 'node:test';
import { createEnterprisePolicy } from '../server/enterprise-core-policy.mjs';

const release = 'f'.repeat(64);
const clients = ['claude-code', 'codex'];
const inventory = [
  { id: 'tools.skill.main', kind: 'skill', framework: 'tools', dependencies: ['tools.mcp.server'] },
  { id: 'tools.mcp.server', kind: 'mcp', framework: 'tools', dependencies: ['tools.skill.deep'] },
  { id: 'tools.skill.deep', kind: 'skill', framework: 'tools' },
  { id: 'tools.skill.alone', kind: 'skill', framework: 'tools' },
  { id: 'tools.skill.broken', kind: 'skill', framework: 'tools', dependencies: ['tools.skill.absent'] },
];
const published = { frameworks: [{ id: release, sha256: release }],
  items: inventory.map(item => ({ id: release + '/' + item.id, itemId: item.id, framework: release, kind: item.kind, title: item.id })) };
const data = { repository: 'https://example.test/catalog', commit: 'c'.repeat(40) };
const source = { catalog: { data, clients: clients.map(id => ({ id })), frameworks: [{ id: 'tools', sha256: release }], items: inventory },
  // Like Catalog: a plan is complete only when every needed item is part of the selection.
  prepareSelection(items, client) {
    const ids = new Set(items.map(item => item.itemId));
    const complete = [...ids].every(id => (inventory.find(item => item.id === id)?.dependencies ?? []).every(need => ids.has(need)));
    return { requestParts: complete ? { plan: { status: 'ok', plan: [...ids].map(item => ({ item })) } } : null };
  } };
const harness = { selectTool: id => ({ status: 'ok', tool: { id, surface: 'cli' } }), listTools: () => ({ tools: clients.map(id => ({ id })) }) };
// As Core documents it: only a prohibition denies a plan step. An unlisted item is not denied, and a prohibition narrowed
// to a repository denies when the caller declares none.
const contracts = {
  deriveChangeIdentity: async () => ({ status: 'ok', changeIdentity: 'change' }),
  validateOrganizationPolicy: value => ({ status: 'ok', value }),
  previewAdmission: ({ organization, request }) => ({ status: 'ok', value: { admitted: !request.plan?.plan.some(step =>
    organization.entries.some(entry => entry.obligation === 'prohibited' && entry.content.item === step.item &&
      (!entry.clients || entry.clients.includes(request.target.client.id)) && (!entry.scopes || entry.scopes.includes('project')))) } }),
};
const permit = (name, extra) => ({ id: 'permit-' + name, obligation: 'permitted', content: { item: 'tools.' + name, framework: 'tools' }, ...extra });
const prohibit = (name, extra) => ({ ...permit(name, extra), id: 'prohibit-' + name, obligation: 'prohibited' });
const needs = ['skill.main', 'mcp.server', 'skill.deep'].map(name => permit(name));
async function offered(entries) {
  const policy = createEnterprisePolicy({ consumer: '/unused', published, catalog: async () => source, core: async () => ({ contracts, harness }),
    summary: { packages: [['core', '1'], ['catalog', '2'], ['scan', '3']].map(([name, version]) => ({ name, version })) } });
  const opened = await policy.openPolicy({ schema: 'urn:aihq:core:organization:0.1.0', id: 'test', entries, sources: { published: [data] } });
  return Object.fromEntries(Object.entries(opened.itemClients).map(([id, list]) => [id.slice(65 + 'tools.'.length), list]));
}
const without = name => needs.filter(entry => entry.id !== 'permit-' + name);

test('an item is offered when it and everything it needs are permitted for the client', async () => {
  assert.deepEqual(await offered(needs), { 'skill.main': clients, 'mcp.server': clients, 'skill.deep': clients });
});

for (const name of ['mcp.server', 'skill.deep']) {
  test(`an item is not offered when a needed item is unlisted or prohibited: ${name}`, async () => {
    assert.equal((await offered(without(name)))['skill.main'], undefined);
    assert.equal((await offered([...needs, prohibit(name)]))['skill.main'], undefined);
    assert.equal((await offered([...without(name), prohibit(name)]))['skill.main'], undefined);
    assert.equal((await offered([...needs, prohibit(name, { repositories: ['github.com/example/app'] })]))['skill.main'], undefined);
  });

  test(`a needed item permitted elsewhere does not help: ${name}`, async () => {
    assert.deepEqual((await offered([...without(name), permit(name, { clients: ['codex'] })]))['skill.main'], ['codex']);
    assert.equal((await offered([...without(name), permit(name, { scopes: ['user'] })]))['skill.main'], undefined);
    assert.equal((await offered([...without(name), permit(name, { repositories: ['github.com/example/app'] })]))['skill.main'], undefined);
    assert.deepEqual((await offered([...needs, prohibit(name, { clients: ['codex'] })]))['skill.main'], ['claude-code']);
  });
}

test('permitting what an item needs never offers the item itself', async () => {
  const name = 'skill.main';
  assert.equal((await offered(without(name)))[name], undefined);
  assert.equal((await offered([...needs, prohibit(name)]))[name], undefined);
  assert.equal((await offered([...without(name), prohibit(name)]))[name], undefined);
  assert.deepEqual((await offered([...without(name), permit(name, { clients: ['codex'] })]))[name], ['codex']);
  assert.equal((await offered([...without(name), permit(name, { scopes: ['user'] })]))[name], undefined);
  assert.equal((await offered([...without(name), permit(name, { repositories: ['github.com/example/app'] })]))[name], undefined);
  assert.equal((await offered([...needs, prohibit(name, { repositories: ['github.com/example/app'] })]))[name], undefined);
});

test('an item that needs something this Catalog lacks is not offered, and an item with no needs is unaffected', async () => {
  assert.deepEqual(await offered([permit('skill.broken'), permit('skill.alone')]), { 'skill.alone': clients });
});
