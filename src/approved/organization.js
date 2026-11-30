import { managedMode, managedNotice, previewPolicyDraft, publishPolicy } from './managed-policy.js';
import {checkedFiles} from './source-files.js';
import { findingDecisionExports } from './scan-decisions.js';
import { readPolicyAuthoring, renderPolicyAuthoring, renderPolicyImport, renderPolicyWorkspace } from './policy-authoring.js';
import { action, downloadJson, facts, field, fileField, hint, input, node, readStored, section, store } from './dom.js';
import { policyHistory, policyPackage, policyReview } from './policy-identity.js';
import { changeText, entryText } from './policy-entries.js';
import { decisionRows, problemRows, repositoryList } from './policy-decisions.js';
import { pinnedInputsUnavailable, readVersionInputs } from './version-inputs.js';

const format = 'aih-workbench-team-selection/1';
const key = 'aih-workbench-local-policy-v1';
const importedKey = 'aih-workbench-imported-policy-v1';

function matchingVersion(current, expected) {
  return typeof current === 'string' && current === expected;
}

export function checkSelection(selection, data, managed = false) {
  const issues = [];
  if (!selection.organization) issues.push('Enter an organization name.');
  if (!selection.clients.length) issues.push(managed
    ? 'The published policy offers no eligible settings for the prepared CLI targets.'
    : 'Choose at least one CLI target.');
  if (selection.clients.some(id => !data.clients.some(client => client.id === id))) issues.push('One or more CLI targets are unavailable.');
  if (selection.items.some(id => !data.items.some(item => item.id === id))) issues.push('One or more exact Catalog items are unavailable.');
  if (managed) {
    if (!selection.catalogPin?.repository || !/^[a-f0-9]{40}$/.test(selection.catalogPin?.commit ?? '')) {
      issues.push('The managed policy has no verified Catalog data pin.');
    }
    return issues;
  }
  for (const [name, version] of Object.entries(selection.versions)) {
    if (!matchingVersion(data.packages?.[name]?.version, version)) issues.push('The installed ' + name + ' version does not match this selection.');
  }
  for (const name of pinnedInputsUnavailable(selection.versionInputs, data)) issues.push('This host cannot open the pinned ' + name + '.');
  const available = Object.entries(data.packages ?? {}).filter(([name, info]) =>
    ['core', 'catalog', 'scan'].includes(name) && typeof info?.version === 'string');
  if (!available.length || available.some(([name]) => !selection.versions[name])) issues.push('Pin the installed package versions.');
  return issues;
}

export function normalizeSelection(value) {
  if (!value || value.format !== format || typeof value.organization !== 'string' ||
    (value.owner !== undefined && typeof value.owner !== 'string') || typeof value.source !== 'string' ||
    !Array.isArray(value.clients) || !Array.isArray(value.items) ||
    [...value.clients, ...value.items].some(id => typeof id !== 'string') ||
    !value.versions || typeof value.versions !== 'object' || Array.isArray(value.versions) ||
    Object.entries(value.versions).some(([name, version]) => !['core', 'catalog', 'scan'].includes(name) || typeof version !== 'string')) {
    throw new Error('Open a team selection exported by this Workbench.');
  }
  // Earlier selections carried a typed owner. It still opens but is no longer kept.
  const versionInputs = readVersionInputs(value.versionInputs ?? {});
  const policyAuthoring = readPolicyAuthoring(value.policyAuthoring);
  return {
    format, organization: value.organization.trim(),
    ...(typeof value.organizationId === 'string' && value.organizationId.trim() && { organizationId: value.organizationId.trim() }),
    ...(typeof value.allowPersonal === 'boolean' && { allowPersonal: value.allowPersonal }),
    source: value.source.trim(), files: checkedFiles(value.files), clients: [...new Set(value.clients)],
    items: [...new Set(value.items)], versions: { ...value.versions },
    ...(Object.keys(versionInputs).length && { versionInputs }),
    ...(policyAuthoring.base || policyAuthoring.rules.length || policyAuthoring.mcp !== 'inherit' ? { policyAuthoring } : {}),
  };
}

// A Tool Setup recipe's plan configures its companion MCP item, which Core admits only inside
// that plan. Name each one for the administrator; a shared title shows the item's Catalog ID.
export function companionNotice({ item, title, recipeTitle }) {
  const name = title === recipeTitle && item ? item : title;
  return recipeTitle + ' includes its MCP server configuration (' + name + '), which members cannot install on its own.';
}

export function toolSetupCompanions(selection, data) {
  const chosen = new Set(selection.items);
  return data.items.filter(recipe => chosen.has(recipe.id) && recipe.kind === 'ai-setup' && recipe.mcpItem).flatMap(recipe => {
    const mcp = data.items.find(item => item.framework === recipe.framework && item.itemId === recipe.mcpItem);
    return mcp && !chosen.has(mcp.id) ? [{ item: mcp.itemId, title: mcp.title ?? mcp.itemId, recipeTitle: recipe.title ?? recipe.itemId }] : [];
  });
}

export function personalFilePermission(draft) {
  if (typeof draft.personalFilePermission === 'boolean') return draft.personalFilePermission;
  // Earlier drafts always saved false. Only true represented a deliberate action.
  return draft.allowPersonal === true ? true : undefined;
}

export function selectionFor(draft) {
  return normalizeSelection({ format, organization: draft.organization, organizationId: draft.organizationId, source: draft.source, files: draft.files,
    allowPersonal: personalFilePermission(draft),
    clients: draft.clients, items: draft.items, versions: draft.versions, versionInputs: draft.versionInputs, policyAuthoring: draft.policyAuthoring });
}

export function publishedSelection() {
  const shared = readStored(key, null);
  const published = shared ?? readStored(importedKey, null);
  if (!published || typeof published.revision !== 'string') return null;
  try {
    return { revision: published.revision, selection: normalizeSelection(published.selection), origin: shared ? 'shared locally' : 'imported' };
  } catch {
    return null;
  }
}

export function restrictEnterprise(data, published) {
  const checked = published && checkSelection(published.selection, data, Boolean(published.source)).length === 0;
  const allowed = checked ? published.selection : { clients: [], items: [] };
  const choices = new Set(allowed.items);
  const items = data.items.filter(item => choices.has(item.id));
  const frameworks = new Set(items.map(item => item.framework));
  return {
    ...data, items, itemClients: published?.source ? allowed.itemClients ?? {} : undefined,
    frameworks: data.frameworks.filter(entry => frameworks.has(entry.id)),
    clients: data.clients.filter(client => allowed.clients.includes(client.id)),
    tools: data.tools.filter(tool => allowed.clients.includes(tool.id)),
    gaps: { ...data.gaps,
      clients: checked ? data.gaps.clients : 'Open a local organization selection to see its CLI targets.',
      catalog: checked ? data.gaps.catalog : 'Open a local organization selection to see its Catalog items.',
    },
  };
}

function coreDraftPreview(api, problems, onPreview) {
  const output = node('div');
  const status = node('p', null, 'ix-hint');
  status.setAttribute('role', 'status');
  const repositories = input('', () => {});
  const denied = node('select');
  denied.append(new Option('Selected items only', ''), ...api.data.items.filter(item => !api.draft.items.includes(item.id)).map(item =>
    new Option(item.title + ' · ' + item.frameworkName, item.id)));
  const preview = action('Preview exact policy with Core', async () => {
    preview.disabled = true;
    output.replaceChildren();
    status.textContent = '';
    try {
      const selection = selectionFor(api.draft);
      const validation = checkSelection(selection, api.data);
      if (validation.length) throw new Error(validation.join(' '));
      const compare = denied.value || repositories.value.trim()
        ? { items: denied.value ? [denied.value] : [], repositories: [null, ...repositoryList(repositories.value)] } : undefined;
      const result = await previewPolicyDraft(selection, api.signal, compare);
      if (api.signal.aborted) return;
      const signature = JSON.stringify(selection);
      if (signature !== JSON.stringify(selectionFor(api.draft))) return;
      if (result.status === 'contradiction') {
        output.append(...problemRows(result.problems));
        status.textContent = 'Core rejected this draft. Change the conflicting rules before review or publication.';
        return;
      }
      const details = node('details');
      details.append(node('summary', 'Complete Core policy'), node('pre', JSON.stringify(result.content, null, 2)));
      const decisions = node('div');
      for (const row of result.admission) {
        const name = api.data.clients.find(client => client.id === row.client)?.name ?? row.client;
        const decision = row.status === 'ok' ? row.value.admitted ? 'Admitted' : 'Denied' : row.reason ?? 'Preview unavailable';
        decisions.append(facts([[name, decision]]));
        for (const denial of row.value?.denials ?? []) decisions.append(hint(denial.message));
        for (const advisory of row.value?.advisory ?? []) decisions.append(hint(advisory.entry + ' · ' + advisory.status));
        for (const requirement of row.value?.fulfilment ?? []) decisions.append(hint(requirement.entry + ' · ' + requirement.status));
      }
      const changes = node('details');
      changes.append(node('summary', 'Review individual policy changes'));
      if (!result.changes?.length) changes.append(hint('No rule edits relative to the starting policy.'));
      for (const row of result.changes ?? []) {
        const difference = node('details');
        difference.append(node('summary', row.change + ' · ' + row.id), hint(changeText(row)), node('pre', JSON.stringify({ before: row.before, after: row.after }, null, 2)));
        changes.append(difference);
      }
      for (const entry of result.retained ?? []) changes.append(hint('Kept beside a draft rule for the same content · ' + entry.id + ' · ' + entryText(entry)));
      for (const row of result.itemAdmission ?? []) {
        const item = api.data.items.find(item => item.id === row.item);
        const decision = row.status === 'ok' ? row.value.admitted ? 'Admitted' : 'Denied' : 'Unavailable';
        decisions.append(facts([['Exception item', item?.title ?? row.item], ['Core decision', decision], ['Draft rule', row.rule]]));
        for (const denial of row.value?.denials ?? []) decisions.append(hint(denial.message));
      }
      const names = new Map(api.data.items.map(item => [item.id, item.title]));
      const inputs = section('Required inputs', ...(result.requiredInputs?.length ? [facts(result.requiredInputs.map(row =>
        [(names.get(row.item) ?? row.item) + ' · ' + row.name, [row.required ? 'Required' : 'Optional', row.secret ? 'Secret supplied by each member' : row.hasDefault ? 'Has a default' : '']
          .filter(Boolean).join(' · ')]))] : [hint('The selected items declare no inputs.')]));
      output.append(changes, decisions, inputs, ...(result.decisions ? [section('Compared requests', ...decisionRows(result.decisions, api.data))] : []), details, action('Export Core policy', () => downloadJson('organization.json', result.content)));
      status.textContent = 'Core policy preview is ready.';
      onPreview?.(signature);
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { preview.disabled = false; }
  });
  preview.disabled = problems.length > 0;
  window.addEventListener('aih-policy-draft-changed', () => {
    output.replaceChildren();
    status.textContent = 'Draft changed. Open a current Core preview before review.';
  }, { signal: api.signal });
  return section('Core policy preview', field('Also check this item', denied), field('Repositories to compare', repositories), preview, status, output);
}

export function reviewTeamSelection(host, api, publish = false) {
  const current = selectionFor(api.draft);
  const problems = checkSelection(current, api.data);
  const review = JSON.stringify(current);
  const reviewed = api.draft.reviewed === review;
  if (publish) publishPolicy(host, api, current, reviewed && !problems.length, () => policyReview(api, current));
  const latest = publishedSelection();
  const output = node('p', null, 'ix-hint');
  output.setAttribute('role', 'status');
  const info = facts([
    ['Organization', current.organization || 'Required'],
    ['CLI targets', String(current.clients.length)],
    ['Exact Catalog items', String(current.items.length)],
    ['Supporting files shared with members', current.files.map(file=>file.name).join(', ') || 'None'],
    ['Current local revision', latest?.revision],
  ]);
  const companions = toolSetupCompanions(current, api.data).map(companion => hint(companionNotice(companion)));
  const list = node('ul');
  for (const issue of problems) list.append(node('li', issue));
  const buttons = node('div', null, 'ix-buttons');
  let previewed;
  let save;
  if (publish) {
    save = action('Share revision in this browser', () => {
      const latestDraft = selectionFor(api.draft);
      if (JSON.stringify(latestDraft) !== api.draft.reviewed || checkSelection(latestDraft, api.data).length) {
        output.textContent = 'Review the current selection before sharing it.';
        return;
      }
      const revision = crypto.randomUUID();
      if (!store(key, { revision, selection: latestDraft })) {
        output.textContent = 'The browser could not store this revision.';
        return;
      }
      output.textContent = 'Shared in this browser. Switch to Enterprise User to see this revision.';
      save.disabled = true;
    }, true);
    save.disabled = !reviewed || problems.length > 0;
    if (!reviewed) output.textContent = 'Record a review of this exact draft first.';
  } else {
    save = action('Record review of this draft', () => {
      const latestDraft = selectionFor(api.draft);
      const latest = JSON.stringify(latestDraft);
      if (latestDraft.policyAuthoring && previewed !== latest) {
        output.textContent = 'Preview the current exact policy with Core first.';
        return;
      }
      api.change('reviewed', latest);
      output.textContent = 'Review recorded for this draft.';
      save.disabled = true;
    }, true);
    save.disabled = reviewed || problems.length > 0;
    if (reviewed) output.textContent = 'Review recorded for this draft.';
  }
  const managed = managedMode();
  if (!publish && api.data.hostMode === 'read-only') {
    host.append(renderPolicyAuthoring(api), coreDraftPreview(api, problems, signature => { previewed = signature; }));
    window.addEventListener('aih-policy-draft-changed', () => { save.disabled = problems.length > 0; }, { signal: api.signal });
  }
  if (!publish || !managed && !current.policyAuthoring) buttons.append(save);
  buttons.append(action('Export selection', () => downloadJson('workbench-team-selection.json', current)));
  host.append(section(publish ? managed ? 'Organization selection draft' : 'Local organization selection' : 'Review the organization selection', info,
    hint(managed ? 'The administrator-configured GitHub branch supplies the member policy. Core evaluates and applies changes.' :
      'This selection controls what the Enterprise User can choose in this browser. Core evaluates and applies changes.'),
    ...companions, list, buttons, ...(!publish || !managed ? [output] : [])));
  host.append(findingDecisionExports(api, current.items));
  if (publish && api.data.hostMode === 'read-only') {
    host.append(coreDraftPreview(api, problems), renderPolicyImport(api), renderPolicyWorkspace(api, current, normalizeSelection),
      ...(managed ? [policyPackage(api, () => selectionFor(api.draft)), policyHistory(api)] : []));
  }
}

// Only a merged pull request identifies who published the policy. A commit author is not verified.
// The branch commit read is shown only when later commits did not change the policy file.
export function publisherFacts(publisher, branchCommit) {
  const commit = typeof publisher?.commit === 'string' ? publisher.commit : null;
  const change = commit && 'policy change ' + commit.slice(0, 7);
  const author = typeof publisher?.author === 'string' ? [['Commit author (unverified)', publisher.author]] : [];
  let rows;
  if (publisher?.status === 'verified' && typeof publisher.login === 'string' && Number.isSafeInteger(publisher.pull) && commit) {
    rows = [['Published by', publisher.login + ' · merged pull request #' + publisher.pull + ' · ' + change]];
  } else if (publisher?.status === 'not-found' && commit) {
    rows = [['Published by', 'Not verified: no merged pull request was found for ' + change], ...author];
  } else if (publisher?.status === 'no-commit') {
    rows = [['Published by', 'Not verified: no commit on this branch changed the policy file.']];
  } else {
    rows = [['Published by', 'GitHub could not be checked for the merged pull request. Try again.'], ...author];
  }
  const later = Boolean(commit && branchCommit && branchCommit !== commit);
  return { rows, branch: branchCommit && (!commit || later) ? ['Branch commit read', branchCommit] : null,
    note: later ? 'Later commits on this branch did not change the policy file.' : null };
}

export function showEnterprisePolicy(host, api) {
  const { published, fullData } = api;
  const output = section('Organization selection');
  if (managedMode()) managedNotice(host, api);
  if (published) {
    const publisher = published.source ? publisherFacts(published.publisher, published.revision) : null;
    output.append(facts([
      [published.source ? 'Organization policy ID' : 'Organization', published.selection.organization],
      ...(publisher?.rows ?? []),
      ['GitHub repository owner', published.source?.repository?.split('/')[0]],
      ['Published Catalog repository', published.selection.catalogPin?.repository],
      ['Published Catalog data commit', published.selection.catalogPin?.commit],
      ['Package version pins', published.source ? 'Unrecorded in the published policy' : null],
      publisher ? publisher.branch ?? ['Branch commit read', null] : ['Local revision', published.revision],
      ['Source', published.origin],
      ['CLI targets', String(published.selection.clients.length)],
      ['Catalog items', String(published.selection.items.length)],
    ]));
    if (publisher?.note) output.append(hint(publisher.note));
    if (published.source) {
      const names = new Map(fullData.items.map(item => [item.id, item.title ?? item.itemId]));
      for (const [label, ids] of [['Eligible Catalog choices', published.selection.items],
        ['Choices excluded by policy', published.selection.excludedItems ?? []]]) {
        const details = node('details');
        const list = node('ul');
        for (const id of ids) list.append(node('li', names.get(id) ?? id.split('/').at(-1)));
        details.append(node('summary', label + ' (' + ids.length + ')'), list);
        output.append(details);
      }
    }
    for (const file of published.selection.files) {
      const details = node('details');
      details.append(node('summary', file.name), node('pre', file.text),
        hint(file.allowUpdates ? 'Updates permitted by the owner.' : 'Owner review required for updates.'),
        ...(file.allowRemoval ? [hint('Members may leave this file out.')] : []));
      output.append(details);
    }
    for (const issue of checkSelection(published.selection, fullData, Boolean(published.source))) output.append(hint(issue));
  } else {
    output.append(hint('There is no organization selection available in this browser.'));
  }
  if (managedMode() || published?.origin === 'shared locally') {
    host.append(output);
    return;
  }
  output.append(fileField('Open team selection', '.json,application/json', async file => {
    if (file.size > 1024 * 1024) throw new Error('Choose a team selection smaller than 1 MB.');
    const selection = normalizeSelection(JSON.parse(await file.text()));
    const issues = checkSelection(selection, fullData);
    if (issues.length) throw new Error(issues.join(' '));
    if (!store(importedKey, { revision: crypto.randomUUID(), selection })) throw new Error('The browser could not open this selection.');
    api.refresh();
    api.status('Team selection opened for this browser.');
  }, api.status));
  host.append(output);
}
