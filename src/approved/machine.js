import { action, checkbox, facts, field, fileField, hint, node, section } from './dom.js';

// One Workbench session id, so a held review can only be applied by the page that asked for it.
const session = crypto.randomUUID();

async function send(path, body, signal) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify({ ...body, role: location.hash.slice(1).split('/')[1] }), signal });
  return response.json().catch(() => ({ status: 'failed', reason: 'The host returned no readable answer.' }));
}
const inspect = (body, signal) => send('/api/report-diagnostics', body, signal);
const machine = (body, signal) => send('/api/machine-trust', body, signal);

const live = element => { element.setAttribute('role', 'status'); return element; };
const none = text => hint(text);
const readable = value => typeof value === 'string' && /[\p{L}\p{N}]/u.test(value) && value.trim() !== '{}' ? value.trim() : null;

function disclosure(title, ...children) {
  const details = node('details');
  details.append(node('summary', title), ...children);
  return details;
}

function group(title, lines, empty) {
  const block = node('div', null, 'ix-stack');
  block.append(node('h4', title));
  if (!lines.length) { block.append(none(empty)); return block; }
  const list = node('ul');
  for (const line of lines) list.append(node('li', line));
  block.append(list);
  return block;
}

const comparisonText = row => ({ older: 'older than its profile', 'not-older': 'not older than its profile',
  'not-compared': 'not compared' + (row.reason === 'no-profile' ? ' (no profile)' : row.reason ? ' (' + row.reason + ')' : '') })[row.comparison] ?? row.comparison;

function profileComparisonResult(answer) {
  const result = node('div', null, 'ix-stack');
  const profiles = answer.profiles.map(entry => entry.id + ' v' + entry.version + ' (' + entry.source + ', checked with ' +
    entry.checkedWith.map(row => row.version).join(', ') + ')').join('; ');
  result.append(facts([['Inspection', answer.observation], ['Core version', answer.package?.version], ['Profiles compared', profiles || 'None'],
    ['Without a profile', answer.withoutProfile.length ? answer.withoutProfile.join(', ') : null]]));
  const requested = new Set(answer.requested);
  const mine = answer.tools.filter(tool => tool.selection === 'requested');
  result.append(group('Version comparison', answer.versions.map(row => [row.tool, 'installed ' + (row.installed ?? 'version not read'),
    comparisonText(row), row.checkedWith && 'profile checked with ' + row.checkedWith.version].filter(Boolean).join(' · ')), 'No tool was compared.'));
  result.append(group('Tools not found', mine.filter(tool => tool.state === 'absent').map(tool =>
    [tool.label ?? tool.target, 'not found on PATH', answer.repairChoices.find(choice => choice.target === tool.target)?.guidance].filter(Boolean).join(' · ')), 'Every requested tool was found.'));
  result.append(group('Tool states', mine.map(tool => [tool.label ?? tool.target, tool.state, tool.version && 'version ' + tool.version].filter(Boolean).join(' · ')), 'No requested tool was reported.'));
  const mentions = row => row.target === undefined || mine.some(tool => tool.target === row.target) || requested.has(row.target) || ['node', 'git', 'npm'].includes(row.target);
  const checks = answer.checks.filter(mentions);
  const line = row => [row.id, row.outcome, row.reason, row.detail].filter(Boolean).join(' · ');
  result.append(group('Skipped offline probes', checks.filter(row => row.outcome === 'skipped').map(line), 'No probe was skipped.'));
  result.append(group('Checks that could not run', checks.filter(row => row.outcome === 'unavailable' || row.outcome === 'failed').map(line), 'Every check ran.'));
  result.append(disclosure('Checks that passed', ...[group('Passed', checks.filter(row => row.outcome === 'passed').map(line), 'No check passed.')]));
  return result;
}

export function profileComparison(api) {
  const output = node('div', null, 'ix-stack');
  const status = live(hint(''));
  const choices = node('fieldset', null, 'ix-stack');
  choices.append(node('legend', 'Tools to compare'));
  const picked = new Set(['claude-code', 'codex', 'gemini'].filter(id => (api.fullData.tools ?? []).some(tool => tool.id === id)));
  for (const tool of api.fullData.tools ?? []) {
    const row = checkbox(tool.label ?? tool.id, picked.has(tool.id), value => { if (value) picked.add(tool.id); else picked.delete(tool.id); });
    choices.append(row);
  }
  let supplied, suppliedName;
  const clear = action('Use Catalog profiles', () => { supplied = suppliedName = undefined; clear.hidden = true; status.textContent = 'Using the published Catalog profiles.'; });
  clear.hidden = true;
  const file = fileField('Or supply a Catalog tool profile', '.json,application/json', async selected => {
    if (selected.size > 64 * 1024) throw new Error('Choose a tool profile up to 64 KiB.');
    supplied = await selected.text();
    suppliedName = selected.name;
    clear.hidden = false;
    status.textContent = selected.name + ' will be compared in place of that tool’s published profile.';
  }, message => { status.textContent = message; });
  const run = action('Compare versions', async () => {
    if (!picked.size) { status.textContent = 'Choose at least one tool.'; return; }
    run.disabled = true;
    status.textContent = 'Reading installed versions offline…';
    output.replaceChildren();
    try {
      const answer = await inspect({ action: 'inspect-profile', tools: [...picked], ...(supplied !== undefined && { profile: supplied }) }, api.signal);
      if (api.signal.aborted) return;
      if (answer.status !== 'ok') { status.textContent = [answer.reason ?? 'Core could not compare these tools.', ...(answer.problems ?? [])].join(' '); return; }
      status.textContent = 'Compared with ' + (suppliedName ?? 'the published Catalog profiles') + '.';
      output.append(profileComparisonResult(answer));
    } catch { if (!api.signal.aborted) status.textContent = 'The comparison could not run.'; }
    finally { run.disabled = false; }
  }, true);
  return disclosure('Compare installed versions with Catalog profiles', hint('Compares each installed CLI’s own version with the version its Catalog tool profile was checked with. Nothing is installed or changed.'),
    choices, file, clear, run, status, output);
}

const yesNo = value => value === true ? 'yes' : value === false ? 'no' : value;

function copyLine(where, copy) {
  const label = { user: 'User level', parentFolders: 'Folders above the project', plugins: 'Plugins' }[where];
  if (copy.state === 'found') return label + ' · found · ' + copy.paths.join(', ');
  if (copy.state === 'none') return label + ' · none found';
  return label + ' · not observed · ' + (copy.reason ?? 'unavailable');
}

const itemName = value => value?.itemId ?? 'an item';

function bindingResult(answer) {
  const result = node('div', null, 'ix-stack');
  result.append(facts([['Inspection', [answer.status, answer.observation].filter(Boolean).join(' · ')], ['Tool', answer.tool?.label ?? answer.tool?.id],
    ['Platform', answer.platform && answer.platform.os + ' ' + answer.platform.arch],
    ['Installed version', answer.installedVersion?.state === 'known' ? answer.installedVersion.version + (answer.installedVersion.source ? ' (read from ' + answer.installedVersion.source + ')' : '')
      : 'not observed · ' + (answer.installedVersion?.reason ?? 'unknown')],
    ['Proven for the installed version', answer.stale === false ? 'yes, current' : answer.stale === true ? 'no, stale' : 'not checked'],
    ['Binding digest', answer.binding]]));
  for (const row of answer.items) {
    const block = section(row.itemId, facts([['Kind', row.kind + (row.key ? ' · key ' + row.key : '')],
      ['Newest proving version', row.observedVersion], ['Stale', row.stale === 'unchecked' ? 'not checked' : yesNo(row.stale)]]));
    block.append(group('Executables on PATH', row.executables.map(entry => entry.name + ' · ' + entry.state), 'This item names no executable.'));
    block.append(group('Same-key files and copies', Object.entries(row.copies ?? {}).map(([where, copy]) => copyLine(where, copy)), 'No file location was observed.'));
    block.append(group('Required inputs', row.inputs.map(name => name + ' · required, value never read'), 'This item declares no input.'));
    result.append(block);
  }
  const blockers = answer.hostBlockers.map(row => ({ 'executable-missing': 'Missing executable ' + row.executable, 'input-required': 'Required input ' + row.input,
    'dependency-missing': 'Missing dependency ' + itemName(row.dependency) })[row.code] + ' · for ' + itemName(row.item));
  result.append(group('Missing dependencies and required inputs', blockers, 'Nothing is missing on this host.'));
  const collisions = answer.warnings.filter(row => row.code === 'same-key-elsewhere');
  result.append(group('Collisions', collisions.map(row => itemName(row.item) + ' · key ' + row.key + ' also at ' + row.where + ' level · ' + row.path), 'No same-key copy was found where Core could read.'));
  result.append(group('Where this tool also reads', answer.warnings.filter(row => row.code === 'also-reads').map(row => row.what + ' (' + row.where + ')'), 'The binding records no extra locations.'));
  result.append(group('Not observed', answer.unchecked.map(row => [row.fact, row.item && itemName(row.item), row.executable, row.reason].filter(Boolean).join(' · ')), 'Every fact was observed.'));
  if (answer.notBound.length) result.append(group('Not inspected', answer.notBound.map(row => row.itemId + ' · ' + row.reason), ''));
  return result;
}

export function bindingInspection(api) {
  const output = node('div', null, 'ix-stack');
  const status = live(hint(''));
  const tool = node('select');
  for (const entry of api.fullData.tools ?? []) tool.append(new Option(entry.label ?? entry.id, entry.id));
  const filter = node('input');
  filter.type = 'search';
  const choices = node('select');
  const chosen = new Map();
  const chips = node('ul', null, 'ix-buttons ix-chips');
  // The picker offers the items this role's own view offers (an organization's selection narrows the Enterprise User's list).
  const state = api.role === 'enterprise' ? ' · offered by the organization policy' : '';
  const items = () => api.currentData().items;
  function fill() {
    const needle = filter.value.trim().toLowerCase();
    const rows = items().filter(item => !chosen.has(item.id) && (!needle || (item.title + ' ' + item.itemId).toLowerCase().includes(needle))).slice(0, 80);
    choices.replaceChildren(...rows.map(item => new Option(item.title + ' · ' + item.itemId + state, item.id)));
    add.disabled = !rows.length || chosen.size >= 16;
  }
  function showChips() {
    chips.replaceChildren(...[...chosen.values()].map(item => {
      const entry = node('li');
      const remove = action('Remove ' + item.title, () => { chosen.delete(item.id); showChips(); fill(); });
      entry.append(remove);
      return entry;
    }));
    run.disabled = !chosen.size;
  }
  const add = action('Add item', () => {
    const item = items().find(entry => entry.id === choices.value);
    if (!item || chosen.size >= 16) return;
    chosen.set(item.id, item);
    showChips();
    fill();
  });
  filter.addEventListener('input', fill);
  const run = action('Inspect against selected items', async () => {
    run.disabled = true;
    status.textContent = 'Reading local files for the tool and each item…';
    output.replaceChildren();
    try {
      const answer = await inspect({ action: 'inspect-binding', tool: tool.value, ids: [...chosen.keys()] }, api.signal);
      if (api.signal.aborted) return;
      if (answer.status !== 'ok') { status.textContent = [answer.reason ?? 'Core could not inspect this tool.', ...(answer.problems ?? [])].filter(Boolean).join(' '); return; }
      status.textContent = 'Inspected ' + (answer.tool?.label ?? answer.tool?.id) + ' against ' + answer.items.length + ' item' + (answer.items.length === 1 ? '' : 's') + '. Nothing was started or changed.';
      output.append(bindingResult(answer));
    } catch { if (!api.signal.aborted) status.textContent = 'The inspection could not run.'; }
    finally { run.disabled = !chosen.size; }
  }, true);
  run.disabled = true;
  fill();
  return disclosure('Inspect a tool against selected items', hint('Reads this host’s files for one tool and the Catalog items you choose: versions, same-key files, missing executables and dependencies, and inputs still required. It starts nothing and never reads an input value.'),
    field('Tool', tool), field('Find a Catalog item', filter), field('Catalog items', choices), add, chips, run, status, output);
}

// --- Trust repairs, certificate export and the macOS session -------------------------------------------------------

function reviewFacts(review) {
  return facts([['Repair or export', review.environment?.repair ?? review.environment?.job], ['Targets', review.environment?.targets?.join(', ')],
    ['Route', review.environment?.route ?? review.request], ['Network', review.environment?.network], ['Review digest', review.reviewDigest]]);
}

function trustLines(review) {
  const trust = review.trust;
  if (!trust) return [];
  const counts = ['added', 'retained', 'removed', 'provenance-changed', 'excluded'].map(name => name + ' ' + (trust.dispositions[name] ?? 0));
  return [group('Files Core would write', trust.outputs?.map(output => [output.effect, output.format, output.certificateCount + ' certificates', output.path].filter(Boolean).join(' · ')) ?? [], 'Core reviewed no output file.'),
  group('Trust sources and exclusions', [...trust.sources.map(source => [source.id, source.kind, source.completeness,
    source.reason && 'not used: ' + source.reason, source.certificates !== undefined && source.certificates + ' certificates'].filter(Boolean).join(' · ')),
  'Certificates · ' + counts.join(' · '),
  ...trust.certificates.filter(certificate => certificate.disposition === 'excluded').map(certificate => 'Excluded · ' + certificate.subject + ' · ' + certificate.reasons.join(', '))], 'Core reported no trust source.'),
  group('Target admission', trust.targets.map(target => [target.id, target.route, target.admission, target.reason, 'verification ' + target.verification?.status,
    target.verification?.reason].filter(Boolean).join(' · ')), 'No target was reviewed.')];
}

function effectLines(review) {
  return group('Effective configuration after Apply', review.steps.map(step => [step.sentence, step.effect, step.path && (step.root === 'user' ? '~/' : '') + step.path,
    step.cantPromise].filter(Boolean).join(' · ')), 'Core reviewed no change.');
}

function programSteps(review) {
  const rows = review.steps.filter(step => step.op === 'process.run' || /persist|environment|registry/i.test(step.sentence ?? ''));
  return group('Steps that run a program or persist environment settings', rows.map(step => [step.op === 'process.run' ? 'runs a program' : 'writes a persistent setting', step.sentence,
    step.cantPromise].filter(Boolean).join(' · ')), 'No reviewed step runs a program or persists an environment setting.');
}

function runLines(run) {
  const block = node('div', null, 'ix-stack');
  block.append(facts([['Result', [run.status, run.completion, run.reason].filter(Boolean).join(' · ')], ['Digest applied', run.reviewDigest]]));
  block.append(group('Files and settings Core read back', run.members.map(member => [member.kind, member.pointer ?? member.path, member.intent, member.outcome, 'check ' + member.check].filter(Boolean).join(' · ')), 'Core reported no member.'));
  block.append(group('Target configuration', (run.targets ?? []).map(target => [target.id, 'configuration ' + target.configuration, 'verification ' + target.verification, target.reason].filter(Boolean).join(' · ')), 'Core reported no target.'));
  if (run.diagnostics?.length) block.append(group('Diagnostics', run.diagnostics.map(row => [row.code, row.reason, row.message].filter(Boolean).join(' · ')), ''));
  return block;
}

// Shows one prepared review and, when Core made it ready, the confirmation and Apply control.
function reviewPanel(api, container, result, { label, onApplied, inspected }) {
  container.replaceChildren();
  const problems = [...(result.problems ?? []), ...(result.review?.environment?.unavailable ?? [])];
  const summary = [['Core preparation', result.status], ['Reason', result.reason ?? result.code]];
  container.append(facts(summary));
  if (result.review) container.append(reviewFacts(result.review), ...trustLines(result.review), effectLines(result.review), programSteps(result.review));
  if (result.applyRefused) container.append(hint(result.applyRefused.reason));
  if (problems.length) container.append(group('Refusals and prerequisites', problems.map(row => [row.reason ?? row.code, row.path, row.message].filter(Boolean).join(' · ')), ''));
  if (result.review?.conflicts?.length) container.append(group('Conflicts', result.review.conflicts.map(row => [row.kind, row.path].filter(Boolean).join(' · ')), ''));
  if (result.review) container.append(disclosure('Core review details', node('pre', JSON.stringify(result.review, null, 2))));
  if (!result.id) return;
  const confirm = checkbox('I reviewed these changes and want Core to make them on this account.', false, value => { apply.disabled = !value; });
  const apply = action(label, async () => {
    apply.disabled = true;
    const answer = await machine({ action: 'apply', id: result.id, reviewDigest: result.review.reviewDigest, confirmed: confirm.querySelector('input').checked }, api.signal);
    if (api.signal.aborted) return;
    container.replaceChildren(facts([['Applied', answer.status]]));
    if (answer.run) container.append(runLines(answer.run));
    else container.append(hint(answer.reason ?? 'Core did not apply this review.'));
    if (answer.inspected) container.append(inspected(answer.inspected));
    if (answer.status === 'applied') onApplied?.(answer);
  }, true);
  apply.disabled = true;
  const cancel = action('Discard review', async () => { await machine({ action: 'cancel', id: result.id }, api.signal); container.replaceChildren(hint('Review discarded. Nothing was changed.')); });
  const buttons = node('div', null, 'ix-buttons');
  buttons.append(apply, cancel);
  container.append(confirm, buttons);
}

function certificateInput(onChange) {
  const certificate = node('input');
  certificate.type = 'file';
  certificate.accept = '.pem,.cer,.crt,application/x-pem-file';
  const noteText = hint('Optional PEM file containing only public CA certificates, up to 64 KiB.');
  noteText.id = 'ix-machine-certificate-' + Math.random().toString(36).slice(2, 8);
  certificate.setAttribute('aria-describedby', noteText.id);
  certificate.addEventListener('change', () => { certificate.removeAttribute('aria-invalid'); onChange(); });
  const wrapper = node('div', null, 'ix-stack');
  const clear = action('Clear certificate', () => { certificate.value = ''; clear.hidden = true; onChange(); });
  clear.hidden = true;
  certificate.addEventListener('change', () => { clear.hidden = !certificate.files.length; });
  wrapper.append(field('Public CA certificate (PEM)', certificate), noteText, clear);
  return { element: wrapper, input: certificate, async read() {
    const file = certificate.files[0];
    if (!file) return undefined;
    if (file.size > 64 * 1024) { certificate.setAttribute('aria-invalid', 'true'); throw new Error('Choose a public CA certificate file up to 64 KiB.'); }
    return file.text();
  } };
}

function inventorySection(api) {
  const list = node('div', null, 'ix-stack');
  const status = live(hint(''));
  const review = node('div', null, 'ix-stack');
  async function refresh() {
    const answer = await machine({ action: 'inventory' }, api.signal);
    if (api.signal.aborted) return;
    list.replaceChildren();
    if (answer.status !== 'ok') { status.textContent = answer.reason ?? 'Core could not list what it manages.'; return; }
    status.textContent = answer.entries.length ? 'Core manages ' + answer.entries.length + ' repair or export on this account.' : 'Core manages no repair or certificate export on this account.';
    for (const entry of answer.entries) {
      const row = node('div', null, 'ix-stack');
      row.append(node('h5', entry.managementId), group('Members', entry.members.map(member => [member.kind, member.pointer ?? member.path, member.state].filter(Boolean).join(' · ')), 'No member.'));
      row.append(action('Preview removal of ' + entry.managementId, async () => {
        review.replaceChildren(hint('Preparing the removal review…'));
        const result = await machine({ action: 'prepare-removal', managementId: entry.managementId }, api.signal);
        if (!api.signal.aborted) reviewPanel(api, review, result, { label: 'Apply removal', onApplied: refresh });
      }));
      list.append(row);
    }
  }
  const load = action('Show what Core manages', refresh);
  return { element: disclosure('Remove a repair or export', hint('Removal is its own review. Files Core created are removed; settings you already had are kept as they were.'), load, status, list, review), refresh };
}

export function trustRepairControls(api) {
  const repair = node('select');
  const target = node('select');
  const route = node('select');
  route.append(new Option('File', 'file'), new Option('Native', 'native'));
  const output = node('div', null, 'ix-stack');
  const status = live(hint(''));
  const platform = node('div', null, 'ix-stack');
  const certificate = certificateInput(reset);
  let definitions = [];
  const inventory = inventorySection(api);
  const preview = action('Preview repair', async () => {
    preview.disabled = true;
    status.textContent = 'Preparing the offline repair review…';
    output.replaceChildren();
    try {
      const text = route.value === 'file' ? await certificate.read() : undefined;
      const result = await machine({ action: 'prepare-repair', repair: repair.value, target: target.value, route: route.value,
        ...(text === undefined ? { source: 'os' } : { certificate: text }) }, api.signal);
      if (api.signal.aborted) return;
      status.textContent = ['Core preparation', result.status, result.reason ?? result.code, 'Preview only'].filter(Boolean).join(' · ');
      reviewPanel(api, output, result, { label: 'Apply reviewed repair', onApplied: () => {
        const removal = action('Preview removal of this repair', async () => {
          const prepared = await machine({ action: 'prepare-removal', managementId: repair.value }, api.signal);
          if (!api.signal.aborted) reviewPanel(api, output, prepared, { label: 'Apply removal', onApplied: () => { output.append(hint('Removal applied. Core read each member back; the settings it created are gone and yours are unchanged.')); inventory.refresh(); } });
        });
        output.append(removal);
        inventory.refresh();
      } });
    } catch (error) { if (!api.signal.aborted) { status.textContent = error.message; certificate.input.focus(); } }
    finally { preview.disabled = !target.value; }
  }, true);
  const effective = node('div', null, 'ix-stack');
  const effectiveStatus = live(hint(''));
  const inspectTrust = action('Inspect effective trust', async () => {
    inspectTrust.disabled = true;
    effectiveStatus.textContent = 'Inspecting Node.js, npm and the selected target offline…';
    effective.replaceChildren();
    try {
      const answer = await inspect({ action: 'repair-inspect', repair: repair.value, target: target.value }, api.signal);
      if (api.signal.aborted) return;
      if (answer.status !== 'ok') throw new Error(answer.reason ?? 'Core could not inspect effective trust.');
      effectiveStatus.textContent = 'Offline trust inspection · ' + answer.observation;
      const line = row => [row.id, row.outcome, row.reason, row.detail].filter(Boolean).join(' · ');
      effective.append(group('Effective trust checks', (answer.checks ?? []).map(line), 'Core returned no check.'),
        group('Observations', (answer.observations ?? []).map(row => readable(row.detail)).filter(Boolean), 'Core returned no readable observation.'));
    } catch (error) { if (!api.signal.aborted) effectiveStatus.textContent = error.message; }
    finally { inspectTrust.disabled = !target.value; }
  });
  function reset() {
    certificate.element.hidden = route.value !== 'file';
    status.textContent = '';
    effectiveStatus.textContent = '';
    effective.replaceChildren();
    output.replaceChildren();
  }
  function pickTargets() {
    const selected = definitions.find(entry => entry.id === repair.value);
    target.replaceChildren(...(selected?.targets ?? []).map(id => new Option(id)));
    preview.disabled = !target.value;
    inspectTrust.disabled = !target.value;
    reset();
  }
  repair.addEventListener('change', pickTargets);
  target.addEventListener('change', reset);
  route.addEventListener('change', reset);
  preview.disabled = true;
  inspectTrust.disabled = true;
  const fieldset = node('fieldset', null, 'ix-stack');
  fieldset.append(node('legend', 'Repair inputs'), field('Repair', repair), field('Target', target), field('Trust route', route), certificate.element,
    inspectTrust, effectiveStatus, effective, preview, status, output);
  const controls = disclosure('Trust repair preview', platform, fieldset, inventory.element);
  const loaded = { done: false };
  async function load() {
    if (loaded.done) return;
    loaded.done = true;
    const answer = await inspect({ action: 'definitions' }, api.signal);
    if (api.signal.aborted) return;
    if (answer.status !== 'ok') { status.textContent = answer.reason ?? 'Published repair definitions are unavailable.'; loaded.done = false; return; }
    definitions = answer.repairs;
    repair.replaceChildren(...definitions.map(entry => new Option(entry.id)));
    pickTargets();
    platform.replaceChildren(facts([['Host', [answer.platform.os, answer.platform.release, answer.platform.architecture].join(' · ')]]),
      hint('Preview first. Applying a repair changes this account’s own configuration, so review the exact files; each repair can be removed again.'));
    const cells = (answer.capabilities ?? []).map(cell => [cell.definitionId, cell.target, cell.route, cell.platform.release, cell.projection].filter(Boolean).join(' · '));
    platform.append(cells.length ? disclosure('Published offline capabilities for this platform family', group('Capabilities', cells, '')) : hint('Core published no offline trust capabilities for this platform family.'));
  }
  controls.addEventListener('toggle', () => { if (controls.open) load(); });
  return controls;
}

export function certificateExportControls(api) {
  const format = node('select');
  format.append(new Option('PEM', 'pem'), new Option('PKCS7 DER', 'pkcs7-der'));
  const destination = node('input');
  destination.placeholder = 'Core’s default name under .aih/exports';
  destination.setAttribute('autocomplete', 'off');
  const status = live(hint(''));
  const output = node('div', null, 'ix-stack');
  const certificate = certificateInput(reset);
  const source = node('select');
  source.append(new Option('This computer’s OS trust', 'os'), new Option('A PEM file I choose', 'file'));
  function reset() { certificate.element.hidden = source.value !== 'file'; status.textContent = ''; output.replaceChildren(); }
  source.addEventListener('change', reset);
  format.addEventListener('change', reset);
  const preview = action('Review certificate export', async () => {
    preview.disabled = true;
    status.textContent = 'Preparing the export review…';
    output.replaceChildren();
    try {
      const text = source.value === 'file' ? await certificate.read() : undefined;
      if (source.value === 'file' && text === undefined) throw new Error('Choose a PEM file or use the OS trust.');
      const result = await machine({ action: 'prepare-export', format: format.value, ...(destination.value.trim() && { output: destination.value.trim() }),
        ...(text === undefined ? { source: 'os' } : { certificate: text }) }, api.signal);
      if (api.signal.aborted) return;
      status.textContent = ['Core preparation', result.status, result.reason ?? result.code].filter(Boolean).join(' · ');
      reviewPanel(api, output, result, { label: 'Write reviewed export', inspected: written => {
        const block = section('Inspected export', facts([['File', '~/' + written.path], ['Format', written.format], ['Size', written.bytes + ' bytes'], ['SHA-256', written.sha256],
          ['Certificates', written.certificates !== undefined ? written.certificates + ' of ' + written.blocks + ' PEM blocks parse as certificates' : written.derSequence === true ? 'DER sequence header present' : undefined]]));
        if (written.subjects?.length) block.append(group('Subjects', written.subjects, ''));
        if (written.status !== 'read') block.append(hint(written.reason));
        return block;
      } });
      if (!result.id && (result.review?.environment?.unavailable?.length || result.problems?.length)) output.append(hint('Core refused this export on this platform. Nothing was written.'));
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { preview.disabled = false; }
  }, true);
  reset();
  const fieldset = node('fieldset', null, 'ix-stack');
  fieldset.append(node('legend', 'Export inputs'), field('Format', format), field('Source', source), certificate.element,
    field('Destination under your home folder', destination), preview, status, output);
  return disclosure('Export a certificate set', hint('Core writes the reviewed PEM or PKCS7 DER file under your home folder, or refuses with its reason when this platform is not supported. Remove an export from the list under Remove a repair or export.'), fieldset);
}

export function macosSessionControls(api) {
  const context = node('select');
  context.append(new Option('Terminal', 'terminal'), new Option('Desktop applications', 'desktop'), new Option('Terminal and desktop applications', 'both'));
  const client = node('select');
  for (const id of ['claude', 'codex', 'cursor', 'gemini', 'copilot', 'windsurf', 'opencode', 'kimi', 'kiro', 'antigravity', 'zed']) client.append(new Option(id));
  const appPath = node('input');
  appPath.placeholder = '/Applications/Example.app';
  const launch = node('select');
  launch.append(new Option('Finder', 'finder'), new Option('Dock', 'dock'));
  const application = node('div', null, 'ix-stack');
  application.append(field('Application client', client), field('Application path', appPath), field('Launched from', launch));
  const status = live(hint(''));
  const output = node('div', null, 'ix-stack');
  const certificate = certificateInput(() => { status.textContent = ''; output.replaceChildren(); });
  function show() { application.hidden = context.value === 'terminal'; status.textContent = ''; output.replaceChildren(); }
  context.addEventListener('change', show);
  show();
  const review = action('Review macOS session request', async () => {
    review.disabled = true;
    output.replaceChildren();
    try {
      const text = await certificate.read();
      const applications = context.value === 'terminal' ? [] : [{ clientId: client.value, appPath: appPath.value.trim(), targets: ['node'], launch: launch.value }];
      const result = await machine({ action: 'prepare-session', repair: 'node-npm-ca', target: 'node', context: context.value, applications,
        ...(text === undefined ? { source: 'os' } : { certificate: text }) }, api.signal);
      if (api.signal.aborted) return;
      status.textContent = ['Core preparation', result.status, result.reason ?? result.code].filter(Boolean).join(' · ');
      reviewPanel(api, output, { ...result, id: undefined }, { label: '' });
      output.prepend(facts([['Requested context', result.request?.context], ['Applications', result.request?.applications?.length ? result.request.applications.map(app => app.clientId + ' at ' + app.appPath + ' (' + app.launch + ')').join('; ') : 'None'],
        ['Repair', result.request?.repair + ' for ' + result.request?.targets?.join(', ')], ['This host', result.request?.hostPlatform]]));
    } catch (error) { if (!api.signal.aborted) status.textContent = error.message; }
    finally { review.disabled = false; }
  }, true);
  const verifyId = node('input');
  verifyId.value = 'node-npm-ca';
  const verifyOutput = node('div', null, 'ix-stack');
  const verify = action('Verify session', async () => {
    verifyOutput.replaceChildren();
    const answer = await machine({ action: 'verify-session', managementId: verifyId.value.trim() }, api.signal);
    if (api.signal.aborted) return;
    verifyOutput.append(facts([['Verification', [answer.status, answer.verification].filter(Boolean).join(' · ')], ['Configuration', answer.configuration], ['Reason', answer.reason ?? answer.code], ['This host', answer.hostPlatform]]),
      group('Diagnostics', (answer.diagnostics ?? []).map(row => [row.reason, row.message].filter(Boolean).join(' · ')), 'No diagnostic.'));
  });
  const fieldset = node('fieldset', null, 'ix-stack');
  fieldset.append(node('legend', 'Session request'), field('Context', context), application, certificate.element, review, status, output);
  const check = node('fieldset', null, 'ix-stack');
  check.append(node('legend', 'Verify a session'), field('Session management ID', verifyId), verify, verifyOutput);
  return disclosure('macOS trust session', hint('Prepares a macOS Node and npm trust session for a terminal, desktop applications or both, then verifies it. Core admits this only on macOS with an admitted profile; elsewhere it refuses with its reason and nothing is written.'), fieldset, check);
}
