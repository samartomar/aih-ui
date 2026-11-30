import { action, downloadJson, facts, field, fileField, hint, input, node, section } from './dom.js';
import { managedWorkspace } from './managed-policy.js';
import { policyRequest, recordStatusText, sourceFacts } from './policy-decisions.js';
import { readPolicyAuthoring } from './policy-authoring.js';
import { exportFindingNotes, restoreFindingNotes } from './scan-decisions.js';

const shortId = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// The author's statement published beside the policy. The host adds verified identity and evidence.
export function policyReview(api, selection) {
  const { accountable, accountableContact, policyLabel, policyRepository } = api.draft;
  if (!accountable?.trim()) return undefined;
  const queue = Array.isArray(api.draft.policyQueue) ? api.draft.policyQueue : [];
  const subjects = [...selection.items, ...(selection.policyAuthoring?.rules ?? []).map(rule => rule.subject)];
  return { accountable: accountable.trim(), contact: accountableContact?.trim() || undefined, label: policyLabel?.trim() || undefined,
    policyRepository: policyRepository?.trim() || undefined, notes: exportFindingNotes(subjects, api.workspace),
    artifacts: queue.map(({ name, kind, sha256 }) => ({ name, kind, sha256 })) };
}

export function draftFromRecord(api, record, policy) {
  const { selection, organization, notes, artifacts, label } = record;
  restoreFindingNotes(notes, api.workspace);
  const known = new Map((Array.isArray(api.draft.policyQueue) ? api.draft.policyQueue : []).map(row => [row.sha256, row]));
  return { ...api.draft, organization: organization.name, organizationId: organization.id, accountable: organization.accountable.name,
    accountableContact: organization.accountable.contact ?? '', policyRepository: organization.repository, policyLabel: label ?? '',
    clients: selection.clients, items: selection.items, versions: selection.versions, versionInputs: selection.versionInputs ?? {},
    personalFilePermission: selection.allowPersonal,
    policyAuthoring: readPolicyAuthoring({ rules: selection.rules, mcp: selection.mcp, base: policy,
      starting: { rules: selection.rules, items: selection.items, mcp: selection.mcp } }),
    policyQueue: artifacts.map(row => known.get(row.sha256)).filter(Boolean), reviewed: '' };
}

export function recordDetails(record, preparedBy) {
  return facts([['Organization', record.organization.name], ['Short ID', record.organization.id], ['Policy repository', record.organization.repository],
    ['Accountable person (declared)', record.organization.accountable.name], ['Contact', record.organization.accountable.contact],
    [preparedBy?.status === 'opened-the-merged-pull-request' ? 'Prepared by' : 'Prepared by (declared)', record.attribution.preparedBy.login], ['Version label', record.label], ['Policy SHA-256', record.policy.sha256],
    ...Object.entries(record.selection.versions).map(([name, version]) => [name + ' version', version]),
    ['Catalog data commit', record.catalog.commit],
    ...record.sources.flatMap(row => row.pins.filter(pin => pin.commit).map(pin => [row.framework + ' source', pin.commit])),
    ['Scoped decisions', String(record.selection.rules.length)],
    ...record.evidence.map(row => ['Evidence · ' + row.item.split('/').at(-1), row.summarySha256 ?? row.status]),
    ['Review notes', String(record.notes.length)], ['Queued files', record.artifacts.map(row => row.name + ' · ' + row.sha256.slice(0, 12)).join(', ') || 'None']]);
}

export function organizationIdentity(api) {
  const { draft, change } = api;
  const { destination } = managedWorkspace();
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const id = input(draft.organizationId, value => {
    change('organizationId', value.trim());
    status.textContent = value && !shortId.test(value.trim()) ? 'Use a short ID of lower-case letters, digits, dots, dashes or underscores.' : '';
  });
  const repository = input(draft.policyRepository || destination?.repository || '', value => {
    change('policyRepository', value.trim());
    status.textContent = destination && value.trim() && value.trim().toLowerCase() !== destination.repository.toLowerCase()
      ? 'This host publishes to ' + destination.repository + '.' : '';
  });
  if (destination && !draft.policyRepository) change('policyRepository', destination.repository);
  const reopen = action('Reopen the published organization', async () => {
    reopen.disabled = true;
    status.textContent = 'Reading the published policy record…';
    try {
      const { record, recordStatus, source, publisher, content, preparedBy } = await policyRequest('record', undefined, api.signal);
      if (api.signal.aborted) return;
      if (!record) throw new Error(recordStatus === 'missing' ? 'The published policy has no record beside it.'
        : recordStatus === 'changed-after-publication' ? 'The record changed after the policy was published. It is not shown as published.' : 'The published record does not match the active policy bytes.');
      output.replaceChildren(recordDetails(record, preparedBy), facts([['Published by', publisher.status === 'verified' ? publisher.login : 'Not verified'], ...sourceFacts('Record source', source)]),
        action('Use this published policy as the draft', () => {
          api.replaceDraft(draftFromRecord(api, record, JSON.parse(content)));
          api.status('Published policy opened as the draft.');
        }));
      const same = record.organization.name === api.draft.organization.trim() && (!api.draft.organizationId || record.organization.id === api.draft.organizationId) &&
        record.organization.accountable.name === api.draft.accountable.trim();
      status.textContent = same ? 'The published identity matches this draft.' : 'The published identity is shown below. This draft differs or is empty.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; } finally { reopen.disabled = false; }
  });
  return section('Organization identity', field('Short ID', id), field('Policy repository', repository),
    field('Accountable person', input(draft.accountable, value => change('accountable', value))),
    field('Contact for the accountable person', input(draft.accountableContact, value => change('accountableContact', value))),
    hint('The accountable person is declared by the author. GitHub supplies the verified publisher.'), ...(destination ? [reopen] : []), status, output);
}

const list = (title, rows) => {
  const details = node('details');
  const entries = node('ul');
  for (const row of rows) entries.append(node('li', row));
  details.append(node('summary', title + ' (' + rows.length + ')'), entries);
  return details;
};
const named = item => item.split('/').at(-1);

export function policyHistory(api) {
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const read = action('Read policy history', async () => {
    read.disabled = true;
    output.replaceChildren(hint('Reading the published revisions…'));
    try {
      const { revisions, comparisons } = await policyRequest('history', undefined, api.signal);
      if (api.signal.aborted) return;
      output.replaceChildren(...revisions.map((row, index) => section(index ? 'Earlier revision' : 'Saved revision', facts([['Commit', row.commit],
        ['Policy SHA-256', row.sha256], ['Published by', row.publisher.status === 'verified' ? row.publisher.login : 'Not verified'],
        ['Policy record', recordStatusText(row.recordStatus)], ['Accountable person (declared)', row.record?.organization.accountable.name], ['Version label', row.record?.label],
        [row.preparedBy?.status === 'opened-the-merged-pull-request' ? 'Prepared by' : 'Prepared by (declared)', row.preparedBy?.login],
        ['Reviewers (declared)', [...new Set(row.record?.notes.map(note => note.reviewer) ?? [])].join(', ') || 'None recorded'],
        ['Evidence', row.record?.evidence.map(entry => named(entry.item) + ' ' + (entry.summarySha256?.slice(0, 12) ?? entry.status)).join(', ') || 'None recorded']]))),
      ...comparisons.map(row => section('Changes from ' + row.before.slice(0, 7) + ' to ' + row.after.slice(0, 7),
        facts([['Published by', row.publishers.map(entry => entry.login ?? 'Not verified').join(' → ')],
          ['Accountable person', row.accountable.map(entry => entry ?? 'Not recorded').join(' → ')],
          ['Prepared by (declared)', row.preparedBy.map(entry => entry ?? 'Not recorded').join(' → ')]]),
        list('Added reviewers', row.reviewers.added.map(entry => entry.name)), list('Removed reviewers', row.reviewers.removed.map(entry => entry.name)),
        list('Changed review notes', [...row.notes.added.map(entry => 'Added · ' + entry.reviewer + ' · ' + entry.reason),
          ...row.notes.removed.map(entry => 'Removed · ' + entry.reviewer + ' · ' + entry.reason), ...row.notes.changed.map(entry => 'Changed · ' + entry.after.reviewer)]),
        list('Changed evidence', [...row.evidence.added.map(entry => 'Added · ' + named(entry.item) + ' · ' + (entry.summarySha256 ?? entry.status)),
          ...row.evidence.removed.map(entry => 'Removed · ' + named(entry.item)),
          ...row.evidence.changed.map(entry => named(entry.before.item) + ' · ' + (entry.before.summarySha256 ?? entry.before.status) + ' → ' + (entry.after.summarySha256 ?? entry.after.status))]),
        list('Changed policy entries', [...row.entries.added.map(entry => 'Added · ' + entry.obligation + ' · ' + entry.id),
          ...row.entries.removed.map(entry => 'Removed · ' + entry.obligation + ' · ' + entry.id), ...row.entries.changed.map(entry => 'Changed · ' + entry.after.id)]))));
      if (!revisions.length) output.replaceChildren(hint('No published policy revision was found.'));
    } catch (error) { if (!api.signal.aborted) output.replaceChildren(hint(error.message)); } finally { read.disabled = false; }
  });
  return section('Policy history', read, output);
}

export function policyPackage(api, selection) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const output = node('div', null, 'ix-stack');
  const save = async (body, name) => {
    status.textContent = 'Preparing the policy package…';
    try {
      const value = await policyRequest('package', body, api.signal);
      if (api.signal.aborted) return;
      downloadJson(name, value);
      status.textContent = 'Exported policy version ' + (value.version.label ? value.version.label + ' · ' : '') + value.version.policySha256.slice(0, 12) + '.';
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
  };
  const draft = action('Export the draft policy and evidence', () => {
    const review = policyReview(api, selection());
    if (!review) { status.textContent = 'Name the accountable person before exporting the complete policy.'; return; }
    return save({ kind: 'policy', selection: selection(), review }, 'workbench-policy-package.json');
  });
  const open = fileField('Open a policy package', '.json,application/json', async file => {
    if (file.size > 3 * 1024 * 1024) throw new Error('Choose a Workbench policy package up to 3 MB.');
    const value = await policyRequest('package-check', { package: JSON.parse(await file.text()) }, api.signal);
    if (api.signal.aborted) return;
    const { version, effective, evidence, record, source } = value;
    output.replaceChildren(facts([['Version label', version.label], ['Policy SHA-256', version.policySha256], ['Record SHA-256', version.recordSha256],
      ['Exported from commit', source?.commitSha ?? 'Draft'], ['Effective result', effective.same ? 'Same on this host' : 'Different on this host'],
      ['Recorded effective result', effective.recorded], ['Effective result here', effective.current],
      ['Evidence identities', value.evidenceSame ? 'All match' : 'Review the differences']]),
    list('Compared evidence', evidence.map(row => [named(row.item), row.status, row.recorded ?? 'none', row.current ?? 'none'].join(' · '))),
    list('Added effective choices', effective.added.map(named)), list('Removed effective choices', effective.removed.map(named)), recordDetails(record),
    hint('This package is a local copy. The configured GitHub revision continues to govern members.'),
    action('Use this package as the draft', () => {
      api.replaceDraft(draftFromRecord(api, record, value.policy));
      api.status('Policy package opened as the draft.');
    }));
    status.textContent = 'Policy package checked on this host.';
  }, message => { if (!api.signal.aborted) status.textContent = message; });
  return section('Complete policy and evidence', field('Version label', input(api.draft.policyLabel, value => api.change('policyLabel', value))),
    draft, action('Export the published policy and evidence', () => save({ published: true }, 'workbench-published-policy.json')), open, status, output);
}
