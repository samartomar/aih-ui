import { buildPackage, compareEvidence, compareRevisions, effectiveOf, identityOf, preparedByOf, readPackage, readRecord } from './policy-record.mjs';

const MAX_FILE = 1024 * 1024;

// Read-only views of the published policy: its record, history, export and the owners of each decision.
export function createPolicyExchange({ checked, exactKeys, comparisonIs, configured, access, readPolicy, publishedRecord, policyHistory, publisherOf,
  recordContent, proposalOf, handlers, destination, problem }) {
  const ready = () => {
    const policy = handlers();
    checked(typeof policy?.decide === 'function' && typeof policy.recordFacts === 'function', 'This Workbench host cannot open policy records.', 503);
    return policy;
  };
  const revisionOf = row => ({ commit: row.commit, blobSha: row.blobSha, sha256: row.sha256, publisher: row.publisher, entries: row.policy?.entries?.length ?? null,
    recordStatus: row.recordStatus, recordSha256: row.recordSha256, record: row.record, preparedBy: preparedByOf(row.record, row.publisher) });

  async function readPublished() {
    configured();
    ready();
    const { content, selection, source } = await readPolicy();
    const { status, record, sha256, text } = await publishedRecord(source.commitSha, content);
    return { content, selection, source, recordStatus: status, record: status === 'matches-policy' ? record : null, recordSha256: sha256 ?? null, recordText: text };
  }

  async function record() {
    const { content, selection, source, recordStatus, record, recordSha256 } = await readPublished();
    const publisher = await publisherOf(source.commitSha, source.path);
    return { status: 'ready', content, selection, source, recordStatus, record, recordSha256, preparedBy: preparedByOf(record, publisher),
      publisher, effective: effectiveOf(selection) };
  }

  async function history() {
    if (problem) return { status: 'unconfigured', revisions: [] };
    ready();
    const revisions = await policyHistory();
    return { status: 'ready', destination, revisions: revisions.map(revisionOf),
      comparisons: revisions.slice(0, -1).map((after, index) => compareRevisions(revisions[index + 1], after)) };
  }

  async function exportPackage(input) {
    configured();
    checked(exactKeys(input, ['kind', 'selection', 'review']) || exactKeys(input, ['published']) && input.published === true,
      'Choose the published policy or the current draft to export.', 400);
    const policy = ready();
    if (input.published) {
      const { content, selection, source, recordStatus, recordText } = await readPublished();
      checked(recordStatus === 'matches-policy', recordStatus === 'changed-after-publication'
        ? 'The record changed after the policy was published, so it cannot be exported as published.' : 'The published policy has no matching record to export.', 409);
      return buildPackage({ policyText: content, recordText, source, selection });
    }
    const proposal = await proposalOf(input);
    const { identity } = await access();
    const recordText = await recordContent(proposal, identity);
    return buildPackage({ policyText: proposal.content, recordText, selection: await policy.openPolicy(JSON.parse(proposal.content)) });
  }

  // A reopened package is compared with what this host's Core, Catalog and Scan inputs produce now.
  async function importPackage(input) {
    const policy = ready();
    checked(exactKeys(input, ['package']) && Buffer.byteLength(JSON.stringify(input.package ?? null)) <= 3 * MAX_FILE,
      'Choose a Workbench policy package.', 400);
    const opened = readPackage(input.package);
    checked(opened, 'The policy package is incomplete or its bytes differ from the recorded version.', 422);
    const { policyText, record, version, effective, source } = opened;
    let selection;
    try { selection = await policy.openPolicy(JSON.parse(policyText)); }
    catch (error) {
      checked(error.policyState !== 'inputs-unavailable', error.message, 503);
      checked(false, 'Core could not validate the policy in this package.', 422);
    }
    const now = effectiveOf(selection);
    const evidence = compareEvidence(record.evidence, await policy.evidenceFor(record.evidence.map(row => row.item)));
    return { status: 'preview', authority: 'preview-only', version, source: source ?? null, policy: JSON.parse(policyText), record: readRecord(record),
      effective: { recorded: effective.sha256, current: now.sha256, same: effective.sha256 === now.sha256,
        added: now.items.filter(id => !effective.items.includes(id)), removed: effective.items.filter(id => !now.items.includes(id)) },
      evidence, evidenceSame: evidence.every(row => row.status === 'same'), identity: identityOf({ version, effective: now.sha256 }) };
  }

  const comparison = async (policy, organization, { items, clients, repositories }) => {
    const installed = await policy.installed?.();
    const decisions = await policy.decide({ organization, ids: items, clients, repositories,
      ...(installed && { installed: installed.inventory, project: installed.project }) });
    return { decisions, installedContext: installed ? { observation: installed.inventory.observation, entries: installed.inventory.entries.length } : null };
  };

  async function compare(input) {
    configured();
    const policy = ready();
    checked(exactKeys(input, ['items', 'clients', 'repositories']) && input.items?.length && comparisonIs(input),
      'Choose up to 16 items, 8 CLI targets and 8 repositories to compare.', 400);
    const { content, source, recordStatus } = await readPublished();
    return { status: 'ready', source, recordStatus, ...await comparison(policy, JSON.parse(content), input) };
  }

  // The team's opinion, Scan's result and Core's decision stay separate, and each names its owner.
  async function explain(input) {
    configured();
    const policy = ready();
    checked(exactKeys(input, ['items', 'clients']) && input.items?.length === 1 && comparisonIs(input), 'Choose one item to explain.', 400);
    const { content, source, recordStatus, record } = await readPublished();
    const organization = JSON.parse(content);
    const [publisher, [scan], core] = await Promise.all([publisherOf(source.commitSha, source.path), policy.evidenceFor(input.items),
      comparison(policy, organization, input)]);
    const [item] = input.items;
    return { status: 'ready', item, source, publisher,
      team: { owner: record ? record.organization.accountable.name : null, role: 'Accountable person (declared)', organization: record?.organization.name ?? null,
        preparedBy: record?.attribution.preparedBy.login ?? null, preparedByStatus: preparedByOf(record, publisher)?.status ?? null, recordStatus, notes: (record?.notes ?? []).filter(note => note.item === item)
          .map(note => ({ ...note, current: note.summarySha256 === scan?.summarySha256 })) },
      scan: { owner: scan?.publisher ?? null, role: 'Scan publisher', ...scan },
      core: { owner: 'Core', policyId: organization.id, administrator: publisher.status === 'verified' ? publisher.login : null, ...core } };
  }

  return [['record', ['GET', record]], ['history', ['GET', history]], ['package', ['POST', exportPackage]],
    ['package-check', ['POST', importPackage]], ['compare', ['POST', compare]], ['explain', ['POST', explain]]];
}
