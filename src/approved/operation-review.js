import { action, checkbox, downloadJson, facts, field, hint, node, section } from './dom.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
const fold = (title, ...children) => {
  const details = node('details');
  details.append(node('summary', title), ...children);
  return details;
};
const line = command => command?.argv?.join(' ');

/** Catalog's blocking problems and its warnings, kept apart. */
export function planFindings(plan) {
  if (!plan) return [];
  const blocking = [
    ...(plan.missing ?? []).map(row => [row.item ?? row.framework, row.reason, row.dependency].filter(Boolean).join(' · ')),
    ...(plan.references ?? []).filter(row => row.kind === 'path').map(row => row.item + ' · file outside its bundle · ' + row.path),
    ...(plan.clashes ?? []).map(row => ['Clash', row.path, row.key, row.reason, row.builtIn, row.items?.join(' and ')].filter(Boolean).join(' · ')),
    ...(plan.unavailable ?? []).map(row => [row.item, row.reason, row.detail].filter(Boolean).join(' · ')),
    ...(plan.problems ?? []).map(row => row.message),
  ];
  const warnings = [
    ...(plan.references ?? []).filter(row => row.kind === 'name').map(row =>
      row.item + ' · namespaced name ' + row.name + (row.means ? ' · most likely ' + row.means : '')),
    ...(plan.warnings ?? []).map(row => [row.code, row.items?.join(', ')].filter(Boolean).join(' · ')),
  ];
  const duplicates = (plan.duplicates ?? []).map(row => ['Duplicate ' + row.by, row.name, row.items.join(' and ')].filter(Boolean).join(' · '));
  return [...(blocking.length ? [node('h4', 'Blocking'), list(blocking)] : []),
    ...(warnings.length ? [node('h4', 'Warnings'), list(warnings)] : []),
    ...(duplicates.length ? [node('h4', 'Duplicates across frameworks'), list(duplicates)] : [])];
}

/** Every planned step with its client, scope and exact source bytes. */
export function operationList(operations) {
  return fold('Planned steps, sources and clients · ' + operations.length, list(operations.map(entry => [
    { fetch: 'Fetch', write: 'Write', link: 'Link', merge: 'Merge' }[entry.op] ?? entry.op, entry.format, entry.root, entry.path, entry.key,
    entry.to && 'links to ' + entry.to, entry.notice && 'notice', entry.render && 'rendered by ' + entry.render,
    entry.clis?.length && (entry.clis.length > 1 ? 'shared by ' : 'for ') + entry.clis.join(', '),
    entry.items?.length && entry.items.join(', '),
    entry.source && [entry.source.path, 'sha256 ' + entry.source.sha256, entry.source.repository, entry.source.commit].filter(Boolean).join(' '),
  ].filter(Boolean).join(' · '))));
}

/** What a review changes beyond file names: settings, hooks, programs, links and what cannot be promised. */
export function reviewEffects(result) {
  const { review, entries } = result;
  const output = [];
  if (result.planSource) {
    output.push(facts(result.planSource.kind === 'local'
      ? [['Own content folder', result.planSource.path], ['Source SHA-256', result.planSource.fingerprint], ['Catalog data', 'None · own content']]
      : [['Catalog data', result.planSource.repository], ['Catalog data revision', result.planSource.commit ?? 'None · not checked against a Git commit']]));
  }
  if (result.recipe) output.push(facts([['Recipe', result.recipe.id], ['Recipe SHA-256', result.recipe.sha256], ['Recipe origin', review?.originNote]]));
  if (result.entryFile) output.push(facts([['Client entry file', result.entryFile], ['Owned content', 'One marked block']]));
  if (result.operations?.length) output.push(operationList(result.operations));
  const steps = review?.steps ?? [];
  const settings = steps.filter(step => step.op === 'merge' || step.format);
  if (settings.length) output.push(node('h4', 'Settings'), list(settings.map(step =>
    [step.path, step.key, step.effect, step.clis?.join(', ')].filter(Boolean).join(' · '))));
  const runs = steps.filter(step => step.executableConfiguration);
  if (runs.length) output.push(node('h4', 'Hooks and programs this configures'), list(runs.map(step => {
    const value = step.executableConfiguration;
    return [step.path, value.kind, value.launches?.map(entry => [entry.command, ...(entry.args ?? [])].join(' ')).join('; '),
      value.plugins?.join(', '), value.connects?.join(', ')].filter(Boolean).join(' · ');
  })));
  const links = steps.filter(step => step.linkType);
  if (links.length) output.push(node('h4', 'Links and copies'), list(links.map(step => [step.path, step.linkType, step.to].filter(Boolean).join(' · '))));
  for (const step of steps.filter(value => value.op === 'plugin')) {
    output.push(section('Native plugin · ' + step.plugin, facts([
      ['Commands', step.commands?.map(line).join('; ')],
      ['Native verification', step.presenceCheck === 'none' ? 'None published. The plugin stays unverified after the commands finish.' : line(step.presenceCheck)],
      ['Removal', step.undo?.map(argv => argv.join(' ')).join('; ') ?? 'No removal command is published.'],
      ['Limits', step.cantPromise], ['Pinned commit', step.commit]]), fold('Contained members', list(step.contains ?? []))));
  }
  const byClient = new Map();
  for (const step of steps) for (const cli of step.clis ?? (step.cli ? [step.cli] : [])) byClient.set(cli, (byClient.get(cli) ?? 0) + 1);
  if (byClient.size) output.push(node('h4', 'Client effects'), list([...byClient].map(([cli, count]) => cli + ' · ' + count + ' changes')));
  if (review?.warnings?.length) output.push(node('h4', 'Review warnings'), list(review.warnings));
  for (const entry of entries ?? []) {
    if (entry.reason !== 'plugin-indivisible') continue;
    output.push(section('This item is part of one plugin', hint('The plugin cannot be split. Remove the whole plugin, or switch this item off where the client supports it.'),
      fold('Everything the plugin holds', list(entry.contains ?? entry.files ?? []))));
  }
  return output;
}

/** One reviewed operation with its own session: prepare, inspect, cancel or approve. */
export function operationPanel(api, { title, label, build, clients, onPrepared }) {
  const enterprise = api.role === 'enterprise';
  const endpoint = enterprise ? '/api/approved-enterprise' : '/api/approved-personal';
  const session = crypto.randomUUID();
  const output = node('div', null, 'ix-stack');
  const status = hint('');
  status.setAttribute('role', 'status');
  const target = node('select');
  for (const client of clients) target.append(new Option(client.name, client.id));
  let project, confirmed = false, working = false, active;
  const post = async (suffix, body) => (await fetch(endpoint + suffix, { method: 'POST', signal: api.signal,
    headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify(body) })).json();
  const binding = result => ({ id: result.id, reviewDigest: result.review.reviewDigest });
  async function discard() {
    const previous = active;
    active = undefined;
    if (previous) return post('-cancel', binding(previous)).catch(() => undefined);
  }
  function reset() {
    output.replaceChildren();
    status.textContent = '';
    void discard();
    update();
  }
  async function prepare(extra = {}) {
    if (working) return;
    let request;
    try { request = build(); } catch (error) { status.textContent = error.message; return; }
    working = true;
    update();
    output.replaceChildren();
    try {
      await discard();
      const result = await post('-prepare', { items: [], files: [], scope: request.scope ?? 'project', ...request, ...extra,
        client: target.value, binding: project, source: enterprise ? api.published?.source : undefined });
      output.append(...reviewEffects(result));
      if (result.review) output.append(facts([['Project folder', result.project ?? project], ['CLI target', target.value], ['Scope', result.scope],
        ['Core review digest', result.review.reviewDigest], ['GitHub commit', result.source?.commitSha]]),
      list((result.review.steps ?? []).map(step => step.sentence ?? step.path)), fold('Open the full Core review', node('pre', JSON.stringify(result.review, null, 2))));
      if (result.plan) output.append(...planFindings(result.plan));
      for (const row of result.diagnostics ?? []) output.append(hint([row.path, row.message ?? row.reason ?? row.code].filter(Boolean).join(' · ')));
      onPrepared?.(result);
      if (!result.id || !['ready', 'partial'].includes(result.status)) { status.textContent = result.reason ?? result.code ?? result.status; return; }
      active = result;
      const apply = action('Apply this reviewed change', async () => {
        active = undefined;
        apply.disabled = true;
        const outcome = await post('-apply', { ...binding(result), confirmed: true, ...(result.status === 'partial' && { allowPartial: true }) });
        status.textContent = outcome.status === 'applied' ? 'Core completed the reviewed change.' : outcome.reason ?? outcome.status;
        output.append(facts([['Core outcome', outcome.status], ['File check', outcome.fileState], ['Run receipt', outcome.runId]]),
          ...(outcome.runId ? [action('Save Core run result', () => downloadJson('workbench-run-result.json', outcome))] : []));
      }, true);
      apply.disabled = true;
      output.append(section(null, checkbox('I reviewed this change and approve it', false, value => { apply.disabled = !value || active !== result; }), apply,
        action('Cancel this review', async () => {
          const outcome = await discard();
          output.replaceChildren();
          status.textContent = outcome?.status === 'cancelled' ? 'Review cancelled. No changes were applied.' : 'Review closed.';
        })));
      status.textContent = 'Core prepared the change for your review.';
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { working = false; update(); }
  }
  const run = action(label, () => prepare());
  const confirmation = checkbox('Confirm the project folder for this change', false, value => { confirmed = value; reset(); });
  function update() { run.disabled = working || !project || !confirmed || !target.value; }
  target.addEventListener('change', reset);
  api.signal.addEventListener('abort', () => {
    if (active) void fetch(endpoint + '-cancel', { method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify(binding(active)) }).catch(() => undefined);
  }, { once: true });
  update();
  const folder = hint('');
  fetch(endpoint, { signal: api.signal }).then(response => response.json()).then(value => {
    if (value.status === 'configured') { project = value.project; folder.textContent = 'Project folder: ' + project; }
    else folder.textContent = value.reason;
    update();
  }).catch(() => {});
  return { node: section(title, folder, field('CLI target for this change', target), confirmation, run, status, output), reset, prepare };
}

