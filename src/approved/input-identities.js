import { action, downloadJson, facts, hint, node, section } from './dom.js';
import { policyRequest } from './policy-decisions.js';

async function read(path, signal) {
  const response = await fetch(path, { signal, cache: 'no-store' });
  const value = await response.json();
  if (!response.ok) throw new Error(value.reason ?? value.error ?? 'These inputs are unavailable on this host.');
  return value;
}

const fold = (title, ...children) => {
  const details = node('details');
  details.append(node('summary', title), ...children);
  return details;
};

// Code, data, evidence and policy each have their own identity. None of them is inferred from another.
export function inputIdentities(api) {
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const check = action('Check code and data provenance', async () => {
    check.disabled = true;
    output.replaceChildren(hint('Reading the installed packages and prepared data…'));
    try {
      const value = await read('/api/input-identities', api.signal);
      if (api.signal.aborted) return;
      const release = value.scanRelease ?? {};
      const policy = api.role === 'individual' ? null
        : await policyRequest('policy', undefined, api.signal).catch(() => api.published?.source ? null : api.published);
      if (api.signal.aborted) return;
      output.replaceChildren(
        ...(value.packages ?? []).map(row => section(row.name + ' package', facts([
          ['Package version', row.version], ['Package build SHA-256', row.sha256], ['Source commit', row.commit ?? 'Not recorded for this build']]))),
        section('Catalog data', facts([['Data repository', value.catalogPin?.repository], ['Data revision', value.catalogPin?.commit ?? 'No pinned data'],
          ['Checked', value.verification?.checked ? value.verification.checked.documents + ' documents against commit ' + value.verification.checked.commit
            : value.verification?.reason ?? 'Not checked against a Git commit']])),
        section('Scan evidence', facts([
          ['Evidence release', release.latest?.tag ?? (release.status === 'not-supplied' ? 'No release index is configured' : release.reason ?? 'Unavailable')],
          ['Release repository', release.latest?.repository], ['Release index SHA-256', release.latest?.indexSha256],
          ['Indexed releases', release.releases?.length ? String(release.releases.length) : null]])),
        section('Team policy', facts(api.role === 'individual' ? [['Policy identity', 'No organization policy governs this personal workspace']]
          : policy?.source ? [['Policy ID', policy.selection.organization], ['Policy commit', policy.source.commitSha], ['Policy blob', policy.source.blobSha],
            ['Policy repository', policy.source.repository]]
          : [['Policy identity', policy ? 'Local selection ' + policy.revision : 'No active organization policy']])),
        fold('Catalog source revisions', ...(value.sources ?? []).map(row => facts([[row.framework, row.pins.map(pin =>
          [pin.id, pin.commit ?? pin.version ?? pin.kind].filter(Boolean).join(' · ')).join(', ')]]))),
        fold('Tool profile versions', ...(value.profiles ?? []).map(row => facts([[row.id, 'Version ' + row.version + ' · ' + row.sha256]]))));
    } catch (error) { if (!api.signal.aborted) output.replaceChildren(hint(error.message)); } finally { check.disabled = false; }
  });
  return section('Code and data provenance', check, output);
}

const states = { supported: 'Supported', unsupported: 'Unsupported format', mismatched: 'Refused by its reader', missing: 'Not supplied' };

export function contractMatrix(api) {
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const check = action('Check format support', async () => {
    check.disabled = true;
    output.replaceChildren(hint('Reading each input with the package that uses it…'));
    try {
      const value = await read('/api/contract-matrix', api.signal);
      if (api.signal.aborted) return;
      const rows = (value.rows ?? []).filter(row => row.roles.includes(api.role));
      if (!rows.length) throw new Error(value.reason ?? 'No format support was reported.');
      const named = side => [side.package, side.version].filter(Boolean).join(' ');
      output.replaceChildren(...rows.map(row => section(row.capability, facts([
        ['Support', states[row.status] ?? row.status], ['Producer', named(row.producer)], ['Consumer', named(row.consumer)],
        ['Formats read', row.supported.join(', ')], ['Formats supplied', row.encountered.filter(Boolean).join(', ') || 'None'],
        ['Reason', row.reason], ['Unavailable action', row.status === 'supported' ? null : row.capability]]))));
    } catch (error) { if (!api.signal.aborted) output.replaceChildren(hint(error.message)); } finally { check.disabled = false; }
  });
  return section('Format support', check, output);
}

// The exact data commit, source revisions, packages and profiles a plan was made from.
export function planInputs(api, items, clients) {
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const check = action('Record plan inputs', async () => {
    check.disabled = true;
    output.replaceChildren(hint('Preparing the selected plans…'));
    try {
      const plans = [];
      for (const client of clients) {
        const query = new URLSearchParams({ client: client.id });
        for (const item of items) query.append('item', item.id);
        plans.push({ client, value: await read('/api/approved-catalog-plan?' + query, api.signal).catch(error => ({ status: 'unavailable', reason: error.message })) });
      }
      if (api.signal.aborted) return;
      output.replaceChildren();
      for (const { client, value } of plans) {
        const { pins } = value;
        output.append(section(client.name, facts([['Plan', value.status], ['Reason', value.reason ?? value.plan?.reason],
          ['Catalog data commit', pins && (pins.catalog?.commit ?? 'None · not checked against a Git commit')],
          ...(pins?.sources ?? []).flatMap(row => row.pins.map(pin => [row.framework + ' source ' + pin.id, pin.commit ?? pin.version ?? pin.kind])),
          ...(pins?.packages ?? []).map(row => [row.name + ' package', row.version + ' · ' + row.sha256]),
          ...(pins?.profiles ?? []).map(row => ['Tool profile ' + row.id, 'Version ' + row.version])])));
      }
      output.append(action('Export plan inputs', () => downloadJson('workbench-plan-inputs.json', { format: 'aih-workbench-plan-inputs/1', items: items.map(item => item.id),
        plans: plans.map(({ client, value }) => ({ client: client.id, status: value.status, pins: value.pins ?? null })) })));
    } catch (error) { if (!api.signal.aborted) output.replaceChildren(hint(error.message)); } finally { check.disabled = false; }
  });
  check.disabled = !items.length || !clients.length;
  return section('Plan inputs', check, output);
}
