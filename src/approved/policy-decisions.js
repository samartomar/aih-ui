import { action, facts, field, hint, input, node, section } from './dom.js';

const endpoint = '/api/enterprise/github/';
const recordStates = { 'matches-policy': 'Names this exact policy', 'changed-after-publication': 'Changed after the policy was published · not shown',
  missing: 'No record beside the policy', invalid: 'Unreadable record', 'policy-changed': 'Names other policy bytes', unchecked: 'GitHub could not be asked when it changed' };
export const recordStatusText = status => recordStates[status] ?? status;

export async function policyRequest(route, body, signal) {
  const response = await fetch(endpoint + route, body === undefined ? { signal, cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? value.reason ?? 'The organization policy is unavailable.');
  return value;
}

export const repositoryList = value => value.split(/[\s,]+/).map(entry => entry.trim()).filter(Boolean);
export const sourceFacts = (label, source) => source ? [[label, 'Configured GitHub revision'], ['Source repository', source.repository],
  ['Source branch', source.baseBranch], ['Source file', source.path], ['Source commit', source.commitSha], ['Source blob', source.blobSha ?? null]] : [];

const outcome = { allowed: 'Allowed', denied: 'Denied', unavailable: 'Preview unavailable' };
const fulfilment = { fulfilled: 'Fulfilled', 'not-fulfilled': 'Missing', 'not-applicable': 'Does not apply', unknown: 'Unknown' };
const advice = { taken: 'Recommendation taken', 'not-taken': 'Recommended and not chosen' };

export function decisionRows(decisions, data) {
  const names = new Map(data.items.map(item => [item.id, item.title]));
  return decisions.map(row => {
    const client = data.clients.find(entry => entry.id === row.client)?.name ?? row.client;
    const block = section([names.get(row.item) ?? row.itemId ?? row.item, client, row.repository ?? 'No declared repository'].join(' · '),
      facts([['Core decision', outcome[row.status] ?? row.status], ['Reason', row.reason],
        ['Installed context', row.installedContext ? 'Included' : row.status === 'unavailable' ? null : 'Not included'],
        ...(row.advisory ?? []).map(entry => ['Advice · ' + entry.entry, advice[entry.status] ?? entry.status]),
        ...(row.fulfilment ?? []).map(entry => ['Requirement · ' + entry.entry, [fulfilment[entry.status] ?? entry.status,
          entry.unknown?.length ? 'missing facts: ' + entry.unknown.join(', ') : ''].filter(Boolean).join(' · ')])]));
    for (const denial of row.denials ?? []) block.append(hint(denial.message));
    return block;
  });
}

export function problemRows(problems) {
  return problems.map(problem => {
    const block = section('Contradiction', hint(problem.message), facts([['Policy path', problem.path]]));
    for (const entry of problem.entries ?? []) {
      block.append(facts([[entry.obligation, entry.id], ['Selects', JSON.stringify(entry.content ?? entry.change)],
        ['Scopes', entry.scopes?.join(', ') ?? 'Any'], ['Clients', entry.clients?.join(', ') ?? 'Any'], ['Repositories', entry.repositories?.join(', ') ?? 'Any']]));
    }
    return block;
  });
}

// The same choices for other CLIs and repositories, under the policy the organization published.
export function compareDecisions(api, items, clients) {
  const repositories = input('', () => {});
  const picker = node('select');
  for (const item of items) picker.append(new Option(item.title, item.id));
  const output = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const compare = action('Compare policy decisions', async () => {
    compare.disabled = true;
    output.replaceChildren();
    status.textContent = 'Asking Core about each CLI and repository…';
    try {
      const value = await policyRequest('compare', { items: [picker.value], clients: clients.map(client => client.id),
        repositories: [null, ...repositoryList(repositories.value)] }, api.signal);
      if (api.signal.aborted) return;
      output.replaceChildren(facts(sourceFacts('Policy source for this comparison', value.source)), facts([['Installed files considered',
        value.installedContext ? value.installedContext.entries + ' entries · ' + value.installedContext.observation : 'Unavailable']]), ...decisionRows(value.decisions, api.fullData));
      status.textContent = 'Comparison ready.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; } finally { compare.disabled = false; }
  });
  compare.disabled = !items.length || !clients.length;
  return section('Compare CLIs and repositories', field('Catalog choice', picker), field('Repositories to compare', repositories), compare, status, output);
}

export function explainChoice(api, item) {
  const output = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const explain = action('Explain this choice', async () => {
    explain.disabled = true;
    status.textContent = 'Reading the team, Scan and Core records…';
    output.replaceChildren();
    try {
      const { selection } = await policyRequest('policy', undefined, api.signal);
      const clients = api.fullData.clients.filter(client => selection.clients.includes(client.id)).map(client => client.id).slice(0, 8);
      const value = await policyRequest('explain', { items: [item.id], clients }, api.signal);
      if (api.signal.aborted) return;
      const { team, scan, core, publisher } = value;
      const opinion = section('Team opinion', facts([['Owner', team.owner ?? 'No accountable person recorded'], ['Organization', team.organization],
        [team.preparedByStatus === 'opened-the-merged-pull-request' ? 'Prepared by' : 'Prepared by (declared)', team.preparedBy],
        ['Policy record', recordStatusText(team.recordStatus)]]));
      for (const note of team.notes) opinion.append(facts([['Reviewer (declared)', note.reviewer], ['Opinion', note.disposition === 'false-alarm' ? 'False alarm' : 'Accepted risk'],
        ['Reason', note.reason], ['Finding', note.finding], ['Evidence SHA-256', note.summarySha256],
        ['Applies to the current assessment', note.current ? 'Yes' : 'No · reconsider']]));
      if (!team.notes.length) opinion.append(hint('The published record holds no opinion about this item.'));
      output.replaceChildren(opinion, section('Scan result', facts([['Owner', scan.owner ?? 'Unverified publisher'], ['Result', scan.label ?? scan.reason ?? scan.status],
        ['Coverage', scan.coverage], ['Recorded findings', scan.findings == null ? null : String(scan.findings)], ['Evidence SHA-256', scan.summarySha256],
        ['Evidence release', scan.release ?? (scan.releaseStatus === 'not-indexed' ? 'Not in the configured release indexes' : 'No release index is configured')]]),
      hint('Scan reports evidence. It does not decide what this organization permits.')),
      section('Core decision', facts([['Owner', core.owner], ['Organization policy', core.policyId], ['Administrator', core.administrator ?? 'Not verified'],
        ['Policy change', publisher?.commit], ...sourceFacts('Policy source', value.source)]), ...decisionRows(core.decisions, api.fullData)));
      status.textContent = 'Each result names its owner.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; } finally { explain.disabled = false; }
  });
  return section('Why this choice is allowed or blocked', explain, status, output);
}
