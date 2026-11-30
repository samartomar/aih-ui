import { action, checkbox, download, downloadJson, facts, field, fileField, hint, input, node, section } from './dom.js';
import { inspectPolicyDraft, readManagedPolicy } from './managed-policy.js';
import { entryText, importedEntries } from './policy-entries.js';
import { exportFindingNotes, restoreFindingNotes } from './scan-decisions.js';

const workspaceFormat = 'aih-workbench-policy-review/1';
const mcpChoices = [['inherit', 'Keep existing policy'], ['grant', 'Grant in chosen frameworks'], ['decline', 'Decline project MCP configuration']];
export const emptyPolicyAuthoring = () => ({ rules: [], mcp: 'inherit' });

const obligations = [['permitted', 'Permit'], ['recommended', 'Recommend'], ['required', 'Require'], ['prohibited', 'Prohibit']];
const repositoryIs = value => /^[a-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) && value.length <= 300 && !value.includes('..');
const selector = (value, check) => value === undefined || Array.isArray(value) && value.length > 0 && value.length <= 32 &&
  value.every(entry => typeof entry === 'string' && check(entry)) && new Set(value).size === value.length;
const narrowed = rule => Boolean(rule.clients || rule.scopes || rule.repositories);
const ruleKey = ({ kind, subject, obligation, clients, scopes, repositories }) =>
  JSON.stringify([kind, subject, obligation, clients ?? null, scopes ?? null, repositories ?? null]);
const ruleOf = ({ kind, subject, obligation, clients, scopes, repositories }) => ({ kind, subject, obligation,
  ...(clients && { clients }), ...(scopes && { scopes }), ...(repositories && { repositories }) });

// Saving an unnarrowed permit or prohibition replaces the earlier one for the same subject.
export function withRule(rules, rule) {
  const direct = row => !narrowed(row) && ['permitted', 'prohibited'].includes(row.obligation);
  return [...rules.filter(row => ruleKey(row) !== ruleKey(rule) &&
    !(direct(row) && direct(rule) && row.kind === rule.kind && row.subject === rule.subject)), ruleOf(rule)];
}

// Saves a rule from the form. An edited rule or imported entry gives way to it, and nothing else does.
export function savedRule(authoring, rule, editing) {
  const rules = editing?.rule ? authoring.rules.filter(row => ruleKey(row) !== ruleKey(editing.rule)) : authoring.rules;
  return { ...authoring, rules: withRule(rules, rule),
    ...(editing?.entry && { removed: [...new Set([...authoring.removed ?? [], editing.entry])] }) };
}

export function readPolicyAuthoring(input) {
  const value = input ?? emptyPolicyAuthoring();
  if (typeof value !== 'object' || Array.isArray(value) || !mcpChoices.some(([id]) => id === value.mcp) ||
    !Array.isArray(value.rules) || value.rules.length > 64 ||
    value.rules.some(rule => !rule || !['framework', 'item', 'kind'].includes(rule.kind) ||
      typeof rule.subject !== 'string' || !rule.subject || rule.subject.length > 300 ||
      !obligations.some(([id]) => id === rule.obligation) ||
      !selector(rule.clients, entry => entry.length <= 128) || !selector(rule.scopes, entry => ['project', 'user'].includes(entry)) ||
      !selector(rule.repositories, repositoryIs)) ||
    new Set(value.rules.map(ruleKey)).size !== value.rules.length ||
    (value.base !== undefined && (value.base?.schema !== 'urn:aihq:core:organization:0.1.0' || !Array.isArray(value.base.entries))) ||
    (value.removed !== undefined && (!value.base || !Array.isArray(value.removed) || value.removed.some(id => typeof id !== 'string'))) ||
    (value.starting !== undefined && (!value.base || !Array.isArray(value.starting?.rules) || !Array.isArray(value.starting.items)))) {
    throw new Error('Open a valid policy editing draft.');
  }
  return { rules: value.rules.map(ruleOf), mcp: value.mcp,
    ...(value.base && { base: value.base }),
    ...(value.starting && { starting: { rules: value.starting.rules.map(ruleOf), items: value.starting.items,
      ...(value.starting.mcp && { mcp: value.starting.mcp }) } }),
    ...(value.removed?.length && { removed: value.removed }) };
}

const option = ([value, text]) => new Option(text, value);
function select(name, values) {
  const control = node('select');
  control.name = name;
  control.append(...values.map(option));
  return control;
}

function disclosure(title, ...children) {
  const details = node('details');
  details.append(node('summary', title), ...children);
  return details;
}

function draftUpdate(api, authoring) {
  api.change('policyAuthoring', readPolicyAuthoring(authoring));
  api.change('reviewed', '');
  window.dispatchEvent(new Event('aih-policy-draft-changed'));
}

export function renderPolicyAuthoring(api) {
  const draft = () => readPolicyAuthoring(api.draft.policyAuthoring);
  const frameworks = api.data.frameworks.map(row => [row.id, row.name]);
  const items = api.data.items.map(row => [row.id, row.title + ' · ' + row.frameworkName]);
  const kinds = [...new Set(api.data.items.map(row => row.kind))].map(kind => [kind, kind]);
  const choices = { framework: frameworks, item: items, kind: kinds };
  const label = rule => choices[rule.kind].find(([id]) => id === rule.subject)?.[1] ?? rule.subject;
  const status = hint('');
  status.setAttribute('role', 'status');
  const changes = node('div', null, 'ix-stack');
  const starting = select('starting-policy', [['selected', 'Selected Catalog items'], ['framework', 'Permit one framework for review']]);
  const startingFramework = select('starting-framework', [['', 'Choose a framework'], ...frameworks]);
  const templateField = field('Starting framework', startingFramework);
  templateField.hidden = true;
  starting.addEventListener('change', () => { templateField.hidden = starting.value !== 'framework'; });
  const templateChanges = node('div', null, 'ix-stack');
  const template = action('Preview starting policy', () => {
    if (starting.value === 'framework' && !startingFramework.value) { status.textContent = 'Choose the framework for this template.'; return; }
    const rules = starting.value === 'framework' ? [{ kind: 'framework', subject: startingFramework.value, obligation: 'permitted' }] : [];
    const mcp = rules.length ? 'decline' : 'inherit';
    const scope = [
      ...draft().rules.map(rule => 'Remove draft rule for ' + label(rule)),
      ...(draft().base ? ['Replace imported starting policy ' + draft().base.id] : []),
      ...(draft().mcp !== 'inherit' ? ['Restore the existing MCP grant choice'] : []),
      ...rules.map(rule => 'Permit ' + label(rule) + ' for the chosen CLI targets'),
      ...(mcp === 'decline' ? ['Decline project MCP configuration until granted explicitly'] : []),
    ];
    const list = node('ul');
    for (const row of scope) list.append(node('li', row));
    templateChanges.replaceChildren(hint(scope.length ? 'Review the draft changes below.' : 'This draft is already at the selected template.'),
      list, action('Restore this starting policy', () => {
        draftUpdate(api, { rules, mcp });
        templateChanges.replaceChildren();
        draw();
        status.textContent = 'Restored the selected policy template. The Catalog choices and queued review files are still saved.';
      }));
  });
  const mode = select('rule-scope', [['framework', 'Framework default'], ['item', 'Exact item exception'], ['kind', 'Content kind']]);
  const subject = select('rule-subject', []);
  subject.required = true;
  const obligation = select('rule-obligation', obligations);
  const limited = select('rule-placement', [['project', 'Project'], ['user', 'User'], ['project,user', 'Project and user']]);
  const ruleClients = new Set();
  const clientChoices = node('fieldset');
  function drawClients() {
    clientChoices.replaceChildren(node('legend', 'Only for these CLIs · every chosen CLI when empty'), ...api.data.clients.map(client =>
      checkbox(client.name, ruleClients.has(client.id), checked => { if (checked) ruleClients.add(client.id); else ruleClients.delete(client.id); })));
  }
  drawClients();
  const ruleRepositories = input('', () => {});
  ruleRepositories.placeholder = 'github.com/owner/name';
  function setSubjects() { subject.replaceChildren(new Option('Choose policy scope', ''), ...choices[mode.value].map(option)); }
  mode.addEventListener('change', setSubjects);
  setSubjects();
  const form = node('form', null, 'ix-stack');
  form.method = 'post';
  form.setAttribute('aria-label', 'Edit a policy rule');
  let editing = null;
  function edit(rule, target, title) {
    editing = target;
    mode.value = rule.kind;
    setSubjects();
    subject.value = rule.subject;
    obligation.value = rule.obligation;
    limited.value = (rule.scopes ?? ['project']).join(',');
    ruleClients.clear();
    for (const client of rule.clients ?? []) ruleClients.add(client);
    drawClients();
    ruleRepositories.value = (rule.repositories ?? []).join(' ');
    status.textContent = 'Editing ' + title + '. Saving the draft rule replaces it.';
    mode.focus();
  }
  const save = node('button', 'Save draft rule', 'ix-secondary');
  save.type = 'submit';
  form.append(field('Rule scope', mode), field('Rule subject', subject), field('Rule effect', obligation), field('Rule placement', limited), clientChoices,
    field('Only in these repositories', ruleRepositories), save);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const current = draft();
    const repositories = ruleRepositories.value.split(/[\s,]+/).filter(Boolean);
    if (repositories.some(value => !repositoryIs(value))) { status.textContent = 'Name each repository as host/owner/name.'; return; }
    const rule = { kind: mode.value, subject: subject.value, obligation: obligation.value,
      ...(ruleClients.size && { clients: [...ruleClients] }), ...(limited.value !== 'project' && { scopes: limited.value.split(',') }),
      ...(repositories.length && { repositories: [...new Set(repositories)] }) };
    const next = savedRule(current, rule, editing);
    if (next.rules.length > 64) { status.textContent = 'Remove a draft rule before adding another.'; return; }
    editing = null;
    draftUpdate(api, next);
    draw();
    const others = next.rules.filter(row => row.kind === rule.kind && row.subject === rule.subject).length - 1;
    status.textContent = 'Saved the draft rule for ' + label(rule) + '.' +
      (others ? ' ' + others + ' other draft rule' + (others === 1 ? '' : 's') + ' for the same content also appl' + (others === 1 ? 'ies.' : 'y.') : '');
  });
  const mcp = select('mcp-configuration', mcpChoices);
  const saveMcp = action('Save MCP policy choice', () => {
    draftUpdate(api, { ...draft(), mcp: mcp.value });
    status.textContent = 'Saved the MCP configuration choice in the draft policy.';
  });
  function draw() {
    const current = draft();
    mcp.value = current.mcp;
    changes.replaceChildren();
    if (current.base) changes.append(facts([['Imported Core policy', current.base.id], ['Baseline entries', current.base.entries.length]]));
    for (const rule of current.rules) {
      const row = node('div', null, 'ix-stack');
      const title = label(rule);
      const description = [rule.kind, title, rule.obligation, rule.scopes?.join(' and '), rule.clients?.join(', '), rule.repositories?.join(', ')].filter(Boolean).join(' · ');
      row.append(hint(description), action('Edit rule for ' + title, () => edit(rule, { rule }, title)), action('Review reversion for ' + title, () => {
        const published = current.starting?.rules.some(entry => ruleKey(entry) === ruleKey(rule));
        row.replaceChildren(hint(published ? 'Remove the starting policy’s rule for ' + title + ' from this draft.'
          : 'Restore the starting policy for ' + title + '.'),
          action('Revert rule for ' + title, () => {
            const active = draft();
            draftUpdate(api, { ...active, rules: active.rules.filter(entry => ruleKey(entry) !== ruleKey(rule)) });
            draw();
            status.textContent = 'Reverted the draft rule for ' + title + '.';
          }));
      }));
      changes.append(row);
    }
    if (current.base) changes.append(renderImported(current));
  }
  function renderImported(current) {
    const list = node('div', null, 'ix-stack');
    const removed = new Set(current.removed ?? []);
    const rows = importedEntries(current, api.data);
    const set = (ids, text) => { draftUpdate(api, { ...draft(), removed: ids }); draw(); status.textContent = text; };
    for (const { entry, rule } of rows) {
      const row = node('div', null, 'ix-stack');
      const gone = removed.has(entry.id);
      const beside = !gone && rule && current.rules.some(own => own.kind === rule.kind && own.subject === rule.subject);
      row.append(hint([entry.id, entryText(entry), gone ? 'Removed in this draft' : rule ? '' : 'This form cannot edit this entry',
        beside ? 'Same content as a draft rule' : ''].filter(Boolean).join(' · ')));
      if (gone) row.append(action('Keep imported entry ' + entry.id, () => set([...removed].filter(id => id !== entry.id), 'Kept the imported entry.')));
      else {
        if (rule) row.append(action('Edit imported entry ' + entry.id, () => edit(rule, { entry: entry.id }, entry.id)));
        row.append(action('Remove imported entry ' + entry.id, () => set([...removed, entry.id], 'Removed the imported entry from this draft.')));
      }
      list.append(row);
    }
    return disclosure('Imported entries (' + rows.length + ')',
      hint('Entries of the starting policy that no draft rule owns. Each stays in force until you edit or remove it.'), list);
  }
  draw();
  return section('Draft policy rules',
    disclosure('Starting policy', field('Starting policy template', starting), templateField, template, templateChanges),
    disclosure('Framework defaults and exceptions', form, changes),
    disclosure('MCP configuration permission', field('MCP configuration', mcp), saveMcp,
      hint('The configured publisher still authorizes publication. CLI targets and this choice affect the policy draft.')),
    status);
}

// A menu approves complete sources. Each member still chooses what to install from it.
export function sourceMenu(api) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const tools = new Set(api.data.items.filter(item => item.kind === 'ai-setup').map(item => item.framework));
  const permitted = id => readPolicyAuthoring(api.draft.policyAuthoring).rules.some(rule =>
    rule.kind === 'framework' && rule.subject === id && rule.obligation === 'permitted' && !narrowed(rule));
  const group = (title, rows) => {
    const choices = node('fieldset', null, 'ix-stack');
    choices.append(node('legend', title));
    for (const row of rows) choices.append(checkbox(row.name + ' · all members', permitted(row.id), checked => {
      const current = readPolicyAuthoring(api.draft.policyAuthoring);
      const rule = { kind: 'framework', subject: row.id, obligation: 'permitted' };
      draftUpdate(api, { ...current, rules: checked ? withRule(current.rules, rule) : current.rules.filter(entry => ruleKey(entry) !== ruleKey(rule)) });
      status.textContent = (checked ? 'Approved ' : 'Removed ') + row.name + (checked ? ' for the member menu.' : ' from the member menu.');
    }));
    return choices;
  };
  return section('Approved source menu', group('Complete framework sources', api.data.frameworks.filter(row => !tools.has(row.id))),
    group('Complete tool sources', api.data.frameworks.filter(row => tools.has(row.id))),
    hint('Members choose from the approved sources. Nothing is installed until they review it.'), status);
}

export function renderPolicyImport(api) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const result = node('div', null, 'ix-stack');
  const picker = fileField('Open a Core organization policy', '.json,application/json', async file => {
    if (file.size > 256 * 1024) throw new Error('Choose a Core policy file up to 256 KB.');
    const content = await file.text();
    const checked = await inspectPolicyDraft(content, api.signal);
    if (api.signal.aborted) return;
    const base = JSON.parse(content);
    const before = readPolicyAuthoring(api.draft.policyAuthoring);
    status.textContent = 'Validated by Core on the prepared Catalog.';
    const original = before.base?.entries ?? [];
    const entries = new Set(base.entries.map(entry => entry.id));
    const removed = original.filter(entry => !entries.has(entry.id));
    const details = disclosure('Inspect the starting policy', node('pre', JSON.stringify(base, null, 2)));
    const use = merge => {
      const current = readPolicyAuthoring(api.draft.policyAuthoring);
      const { rules, mcp } = merge ? current : emptyPolicyAuthoring();
      draftUpdate(api, { rules, mcp, base });
      if (!api.draft.organization) api.change('organization', checked.selection.organization);
      status.textContent = 'Imported starting policy saved in this review workspace.';
      result.replaceChildren();
      api.refresh();
    };
    result.replaceChildren(facts([['Policy', base.id], ['Validated entries', base.entries.length],
      ['Prior starting entries absent in this file', removed.length], ['Local rule edits', before.rules.length]]),
      hint('Extend keeps this draft’s rule edits on the imported starting policy. Replace resets those edits.'),
      details, action('Extend imported policy', () => use(true)), action('Replace draft starting policy', () => use(false)));
  }, message => { if (!api.signal.aborted) status.textContent = message; });
  return section('Import a starting policy', picker, status, result);
}

const bySha = /^[a-f0-9]{64}$/;
const fileName = /^[^/\\\x00-\x1f]{1,200}$/;
const validQueue = value => Array.isArray(value) && value.length <= 16 && value.every(row => row &&
  typeof row.name === 'string' && fileName.test(row.name) && ['artifact', 'evidence'].includes(row.kind) &&
  typeof row.bytes === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(row.bytes) && row.bytes.length <= 180 * 1024 && bySha.test(row.sha256));
const shaOf = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');

export function renderPolicyWorkspace(api, selection, normalizeSelection) {
  let queue = validQueue(api.draft.policyQueue) ? api.draft.policyQueue : [];
  const status = hint('');
  status.setAttribute('role', 'status');
  const listing = node('ul');
  function drawQueue() {
    listing.replaceChildren(...queue.map(row => {
      const item = node('li', [row.kind, row.name, row.sha256].join(' · '));
      item.append(action('Download ' + row.name, () => download(row.name,
        Uint8Array.from(atob(row.bytes), value => value.charCodeAt(0)), 'application/octet-stream')));
      return item;
    }));
  }
  const add = kind => async file => {
    if (file.size > 128 * 1024 || queue.length >= 16 || !fileName.test(file.name)) throw new Error('Choose up to sixteen named files, each up to 128 KB.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sha256 = await shaOf(bytes);
    if (api.signal.aborted) return;
    const encoded = new FileReader();
    const base64 = await new Promise((resolve, reject) => {
      encoded.onload = () => resolve(encoded.result.split(',').at(-1));
      encoded.onerror = reject;
      encoded.readAsDataURL(file);
    });
    if (api.signal.aborted) return;
    if (queue.some(row => row.kind === kind && row.sha256 === sha256)) { status.textContent = 'That exact file is already queued.'; return; }
    queue = [...queue, { name: file.name, kind, sha256, bytes: base64 }];
    api.change('policyQueue', queue);
    drawQueue();
    status.textContent = 'Queued ' + file.name + ' for review.';
  };
  const fail = message => { if (!api.signal.aborted) status.textContent = message; };
  const save = action('Export review workspace', () => downloadJson('workbench-policy-review.json', {
    personalFilePermission: selection.allowPersonal,
    format: workspaceFormat, selection, queue, notes: exportFindingNotes(selection.items, api.workspace),
  }));
  const open = fileField('Open a review workspace', '.json,application/json', async file => {
    if (file.size > 4 * 1024 * 1024) throw new Error('Choose a Workbench review workspace up to 4 MB.');
    const value = JSON.parse(await file.text());
    if (value?.format !== workspaceFormat || !validQueue(value.queue)) throw new Error('Choose a supported Workbench review workspace.');
    if (value.personalFilePermission !== undefined && typeof value.personalFilePermission !== 'boolean') {
      throw new Error('The review workspace has an invalid personal-file permission.');
    }
    const candidate = normalizeSelection(value.selection);
    for (const row of value.queue) {
      const bytes = Uint8Array.from(atob(row.bytes), character => character.charCodeAt(0));
      if (await shaOf(bytes) !== row.sha256) throw new Error('A queued file does not match its recorded digest.');
    }
    if (api.signal.aborted) return;
    restoreFindingNotes(value.notes ?? [], api.workspace);
    api.replaceDraft({ ...api.draft, ...candidate, format: api.draft.format,
      allowPersonal: undefined, personalFilePermission: value.personalFilePermission ?? (candidate.allowPersonal === true ? true : undefined),
      policyAuthoring: candidate.policyAuthoring ?? emptyPolicyAuthoring(), policyQueue: value.queue, reviewed: '' });
  }, fail);
  const active = node('div', null, 'ix-stack');
  const openActive = action('Inspect active member policy', async () => {
    try {
      const published = await readManagedPolicy(api.signal);
      if (api.signal.aborted) return;
      active.replaceChildren(facts([['Active branch commit', published.source.commitSha], ['Policy blob', published.source.blobSha]]),
        disclosure('Active Core policy', node('pre', published.content)));
    } catch (error) { fail(error.message); }
  });
  drawQueue();
  return section('Review workspace', fileField('Queue a policy artifact', '', add('artifact'), fail),
    fileField('Queue evidence', '', add('evidence'), fail), listing, save, open, openActive, active, status);
}
