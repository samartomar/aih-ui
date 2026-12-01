import { action, facts, hint, node } from './dom.js';

const short = digest => typeof digest === 'string' ? digest.slice(0, 12) : digest;
const megabytes = bytes => Number.isFinite(bytes) ? (bytes / 1048576).toFixed(1) + ' MB' : null;
const command = argv => Array.isArray(argv) ? argv.join(' ') : null;
const host = url => { try { return new URL(url).host; } catch { return null; } };

const routeLabels = {
  managed: 'Core acquires the pinned artifact and manages the folder it fills',
  'upstream-installer': 'Upstream installer you chose: Core runs the installer program but does not manage what it writes',
  unavailable: 'Not available for this platform',
};

/**
 * Reads a Catalog Tool Setup preview into one entry per tool: the route, the qualification the plan names, the
 * artifact, the executable, the Python runtime, the configuration commands and any refusal. Nothing is guessed:
 * a field the plan or its qualification records do not carry stays absent.
 */
export function reviewModel(result, titles = new Map()) {
  const plan = Array.isArray(result?.plan) ? result.plan : [];
  const unavailable = Array.isArray(result?.unavailable) ? result.unavailable : [];
  const records = Array.isArray(result?.qualifications) ? result.qualifications : [];
  const ids = [...new Set([
    ...plan.filter(step => step.op === 'acquire' || step.op === 'upstream-installer' || step.op === 'tool-command').map(step => step.aiSetup),
    ...unavailable.map(entry => entry.item).filter(id => typeof id === 'string' && id.includes('.ai-setup.')),
    ...records.map(record => record.subject?.aiSetup),
    ...(result?.upstream ?? []),
  ].filter(Boolean))];
  const platform = result?.platform ?? {};
  const tools = ids.map(id => {
    const acquire = plan.find(step => step.op === 'acquire' && step.aiSetup === id);
    const installer = plan.find(step => step.op === 'upstream-installer' && step.aiSetup === id);
    const commands = plan.filter(step => step.op === 'tool-command' && step.aiSetup === id);
    const own = records.filter(record => record.subject?.aiSetup === id);
    const named = own.find(record => record.sha256 === acquire?.qualification);
    const refusals = unavailable.filter(entry => entry.item === id);
    const route = installer ? 'upstream-installer' : acquire ? 'managed' : 'unavailable';
    const record = named ?? own[0];
    const members = named?.members ?? [];
    const program = acquire?.executable ? acquire.executable.split('/').at(-1) : null;
    return {
      id, title: titles.get(id) ?? id.split('.').at(-1), route, routeLabel: routeLabels[route],
      version: acquire?.version ?? record?.subject?.version,
      qualification: record ? { sha256: record.sha256, status: record.status, date: record.date, run: record.run,
        reason: record.reason, named: Boolean(named), others: own.length - (named ? 1 : 0) } : null,
      refusals, cell: acquire?.cell ?? platform.cell, hostCell: platform.host,
      artifact: acquire?.distribution ?? null, members,
      executable: acquire?.executable ?? null,
      executableSha256: members.find(member => member.executable && (member.path === program || member.path.endsWith('/' + program)))?.sha256 ?? null,
      into: acquire?.into ?? null,
      interpreter: acquire?.interpreter ?? null, closure: acquire?.closure ?? null,
      installer: installer ? { argv: installer.argv, managed: installer.managed, approval: installer.approval } : null,
      commands: commands.map(step => ({ argv: step.argv, approval: step.approval, executable: step.executable, readback: step.readback,
        restore: step.restore, capture: priorCapture(step) })),
    };
  });
  return { platform, tools };
}

// A restore argument list holds the prior value exactly once, as a whole argument, and a readback reads it first.
export function priorCapture(step) {
  const holders = (step.restore?.argv ?? []).filter(value => value === '<prior>').length;
  if (!step.restore) return { available: false, reason: 'The recipe gives no restore command, so Core cannot undo this change.' };
  if (holders !== 1 || !step.readback) return { available: false, reason: 'The restore command does not hold the prior value exactly once or no readback is declared.' };
  return { available: true, reason: 'The readback runs first and its output is kept as the prior value; removal runs the restore with that value.' };
}

// A closure wheel may carry a recorded build. Core builds it only when its qualified bytes are not obtainable or not
// installable; bytes that differ from the qualified ones are refused, never replaced by a build.
export function closureSummary(closure) {
  if (!Array.isArray(closure)) return 'None recorded';
  const builds = closure.filter(wheel => wheel.build).length;
  return closure.length + ' qualified wheel' + (closure.length === 1 ? '' : 's') + (builds
    ? ' · Core may build ' + builds + ' from pinned source when the qualified bytes are not obtainable or not installable'
    : ' · no source build is recorded');
}

export function allowedBuilds(closure) {
  const pinned = file => file ? [file.file ?? file.url, file.sha256].filter(Boolean).join(' · ') || 'not recorded' : 'not recorded';
  const each = (rows, none, describe) => !Array.isArray(rows) ? 'not recorded' : rows.map(describe).join(', ') || none;
  const line = values => values.filter(Boolean).join(' · ');
  return (Array.isArray(closure) ? closure : []).filter(wheel => wheel.build).map(({ name, version, build }) => [
    name + ' ' + version, 'source ' + pinned(build.source),
    'built with ' + each(build.dependencies, 'no other wheel', wheel => line([wheel.name + ' ' + wheel.version, wheel.sha256])),
    'host programs observed at qualification: ' + each(build.tools, 'none', tool => line([tool.name, tool.version, tool.sha256])),
    'a built wheel is never byte-qualified',
  ].join(' · '));
}

function list(title, rows, open = false) {
  const details = node('details');
  details.open = open;
  details.append(node('summary', title));
  const items = node('ul');
  for (const row of rows) items.append(node('li', row));
  details.append(items);
  return details;
}

function toolCard(tool) {
  const card = node('div', null, 'ix-stack');
  const qualification = tool.qualification;
  const qualified = qualification?.status === 'qualified';
  card.append(node('h4', tool.title + (tool.version ? ' ' + tool.version : '')));
  card.append(facts([
    ['Route', tool.routeLabel],
    ['Qualification', qualification ? [qualification.status, 'record ' + short(qualification.sha256), qualification.date, 'run ' + short(qualification.run)].filter(Boolean).join(' · ') : 'No qualification record names this tool on this platform'],
    ['Qualification record used by the plan', qualification ? (qualification.named ? 'Yes, the plan names ' + qualification.sha256 : 'No acquisition step names it') : null],
    ['Other records for this tool and platform', qualification?.others ? String(qualification.others) : null],
    ['Qualification reason', qualification?.reason],
    ['Platform', [tool.cell ? 'Plan for ' + tool.cell : null, tool.hostCell ? 'this computer is ' + tool.hostCell : null].filter(Boolean).join(' · ') || null],
    ['Supported on the reviewed platform', tool.route === 'upstream-installer' ? 'Not applicable · Catalog does not qualify an upstream installer' : tool.route === 'managed' && qualified && qualification.named ? 'Yes · qualified for ' + tool.cell : 'No · ' + (qualification ? qualification.status : 'no qualification record') + (tool.cell ? ' for ' + tool.cell : '')],
    ['Supported on this computer', tool.hostCell && tool.cell ? (tool.hostCell === tool.cell && qualified ? 'Yes' : 'No · this computer is ' + tool.hostCell) : null],
  ]));
  for (const refusal of tool.refusals) {
    card.append(hint('Refused for ' + (refusal.cell ?? tool.cell) + ' · ' + [refusal.reason, refusal.cause, refusal.detail].filter(Boolean).join(' · ')));
  }
  if (tool.artifact) {
    card.append(facts([
      ['Artifact', [tool.artifact.file, tool.artifact.kind, megabytes(tool.artifact.bytes)].filter(Boolean).join(' · ')],
      ['Artifact SHA-256', tool.artifact.sha256],
      ['Artifact source', tool.artifact.url ? host(tool.artifact.url) + ' · ' + tool.artifact.url : 'Resolved by exact identity when Core applies it'],
      ['Executable', tool.executable ? 'Home folder · ' + tool.executable : null],
      ['Executable SHA-256', tool.executableSha256],
      ['Folder Core fills', tool.into ? 'Home folder · ' + tool.into : null],
    ]));
    if (tool.members.length) card.append(list('Archive members Core extracts (' + tool.members.length + ')',
      tool.members.map(member => member.path + ' · ' + (member.executable ? 'executable' : 'file') + ' · ' + member.sha256)));
  }
  if (tool.interpreter) {
    const fallback = tool.interpreter.fallback;
    card.append(facts([
      ['Python interpreter', 'Tries an installed interpreter in ' + tool.interpreter.range + ' first when Core finds one' + (fallback ? ', then the pinned fallback' : '')],
      ['Pinned fallback interpreter', fallback ? [fallback.file, 'CPython ' + fallback.version, megabytes(fallback.bytes)].filter(Boolean).join(' · ') : 'None recorded'],
      ['Fallback SHA-256', fallback?.sha256],
      ['Wheel closure', closureSummary(tool.closure)],
      ['Expected version readback', tool.version ? 'Core reads ' + tool.version + ' back from the installed environment' : null],
    ]));
    if (tool.closure?.length) card.append(list('Wheel closure (' + tool.closure.length + ')',
      tool.closure.map(wheel => wheel.name + ' ' + wheel.version + ' · ' + wheel.sha256)));
    const builds = allowedBuilds(tool.closure);
    if (builds.length) card.append(list('Allowed source builds (' + builds.length + ')', builds));
  } else if (tool.artifact) {
    card.append(facts([['Expected version readback', tool.version ? 'Core reads ' + tool.version + ' from the acquired tool' : null]]));
  }
  if (tool.installer) {
    card.append(facts([
      ['Upstream installer command', command(tool.installer.argv)],
      ['Managed by Core', tool.installer.managed === false ? 'No. Core cannot remove what the installer writes; removal releases only Core’s record.' : 'Yes'],
      ['Approval', tool.installer.approval],
      ['Impact', tool.artifact || tool.commands.length ? 'This plan also carries managed steps for this tool.'
        : 'This plan carries no pinned artifact and no settings command for this tool. Core runs only the installer program after approval.'],
    ]));
  }
  for (const step of tool.commands) {
    card.append(facts([
      ['Tool command', command(step.argv)],
      ['Approval', step.approval],
      ['Pinned executable', step.executable ? (step.executable.root ?? 'user') + ' · ' + step.executable.path : null],
      ['Readback', step.readback ? command(step.readback.argv) + ' must show ' + step.readback.expected : null],
      ['Restore', step.restore ? command(step.restore.argv) : 'None recorded'],
      ['Prior value capture', (step.capture.available ? 'Available. ' : 'Not available. ') + step.capture.reason],
    ]));
  }
  if (!qualified && tool.route === 'managed') card.append(hint('This tool is acquired only from a qualified record.'));
  return card;
}

function checkRows(answer) {
  const rows = [];
  if (answer.status === 'unavailable') return [hint(answer.reason ?? 'This computer could not be checked.')];
  rows.push(facts([
    ['Core was asked on this computer', answer.status === 'not-attempted' ? 'No. ' + answer.reason : 'Yes, read-only. The prepared review was discarded and no tool was acquired or run.'],
    ['Core answer', answer.core ? [answer.core.status, answer.core.code].filter(Boolean).join(' · ') : null],
    ['Core reason', answer.core?.reason],
    ['Acquired in this account', answer.installed?.status === 'ready'
      ? answer.installed.entries.length ? answer.installed.entries.map(entry => entry.managementId).join(', ') : 'No AI setup is acquired (Core inventory, ' + answer.installed.observation + ')'
      : 'Core inventory unavailable'],
  ]));
  for (const entry of answer.unavailable ?? []) rows.push(hint([entry.item ?? entry.recipe, entry.reason, entry.detail].filter(Boolean).join(' · ')));
  const cache = answer.cache;
  if (cache) {
    rows.push(node('h5', 'Local artifact cache'));
    rows.push(hint(cache.configured ? 'The host’s artifact folder is read for each planned file.' : cache.reason ?? 'No local artifact folder is configured. Core would download each file from its pinned source.'));
    const states = Map.groupBy(cache.files, file => file.state);
    rows.push(hint(cache.files.length + ' planned files · ' + [...states].map(([state, files]) => files.length + ' ' + state).join(', ')));
    if (cache.files.length) rows.push(list('Planned files and their local state', cache.files.map(file =>
      [file.file, file.state, file.state === 'different' ? 'found ' + file.observedSha256 : null].filter(Boolean).join(' · '))));
  }
  for (const step of answer.core?.steps ?? []) {
    if (step.program) rows.push(facts([
      ['Program', command(step.program.argv)], ['Program SHA-256', step.program.executableSha256],
      ['Managed by Core', String(step.program.managed)], ['What Core cannot remove', step.program.cantRemove],
      ['Prior value read first', step.program.prior ? command(step.program.prior.argv) : null],
      ['Restore', step.program.restore ? command(step.program.restore.argv) : null],
    ]));
    if (step.interpreter) rows.push(facts([
      ['Installed interpreter', step.interpreter.installed ? step.interpreter.installed.path + ' · ' + step.interpreter.installed.version : 'None in range'],
      ['Pinned fallback', step.interpreter.fallback?.file],
    ]));
    if (step.acquire && step.sentence) rows.push(facts([['What Core would do', step.sentence]]));
    if (step.acquire) rows.push(list('Downloads Core would make', step.acquire.downloads.map(download =>
      download.role + ' · ' + download.file + ' · ' + download.source.kind + (download.source.url ? ' · ' + download.source.url : ''))));
  }
  return rows;
}

/** The review panel under a CLI target's Tool Setup preview. `check` asks the host to run Core's read-only check. */
export function renderToolReview(client, result, { titles, check } = {}) {
  const model = reviewModel(result, titles);
  const box = node('details', null, 'ix-tool-card');
  box.open = true;
  box.append(node('summary', client.name + ' · Review qualification and acquisition before accepting'));
  if (!model.tools.length) {
    box.append(hint('This preview carries no tool qualification to review.'));
    return box;
  }
  box.append(hint('Nothing here installs or runs a tool. Core acquires and verifies a tool only after a separate reviewed approval.'));
  for (const tool of model.tools) box.append(toolCard(tool));
  box.append(renderRoutes(result.plan));
  if (check) {
    const output = node('div', null, 'ix-stack');
    output.setAttribute('role', 'status');
    const button = action('Check this computer with Core', async () => {
      button.disabled = true;
      output.replaceChildren(hint('Asking Core to prepare a read-only review…'));
      try {
        output.replaceChildren(...checkRows(await check()));
      } catch {
        output.replaceChildren(hint('Core could not be asked on this computer.'));
      } finally {
        button.disabled = false;
      }
    });
    box.append(button, output);
  }
  return box;
}

const opKey = ({ clis, ...step }) => JSON.stringify(step);
const opLabel = step => [step.op, step.root, step.path ?? step.file ?? step.into ?? step.aiSetup, step.key].filter(Boolean).join(' · ');

/**
 * Splits the previews of several CLI targets into what every target receives and what differs per target, so one
 * configuration flow shows the shared inputs and each target's own settings.
 */
export function sharedAndSpecific(results) {
  const entries = results.map(({ client, result }) => ({ client, steps: Array.isArray(result?.plan) ? result.plan : [] }))
    .filter(entry => entry.steps.length);
  if (entries.length < 2) return null;
  const counts = new Map();
  for (const { steps } of entries) for (const key of new Set(steps.map(opKey))) counts.set(key, (counts.get(key) ?? 0) + 1);
  const shared = entries[0].steps.filter(step => counts.get(opKey(step)) === entries.length);
  const keys = new Set(shared.map(opKey));
  return { shared, specific: entries.map(({ client, steps }) => ({ client, steps: steps.filter(step => !keys.has(opKey(step))) })) };
}

export function renderSharedAndSpecific(results) {
  const split = sharedAndSpecific(results);
  if (!split) return null;
  const box = node('details', null, 'ix-tool-card');
  box.open = true;
  box.append(node('summary', 'Shared inputs and CLI-specific settings'));
  box.append(hint('The platform, tool choices and acquired tools are shared. Each CLI receives its own configuration entries.'));
  box.append(list('Shared by every selected CLI (' + split.shared.length + ')', split.shared.map(opLabel), true));
  for (const { client, steps } of split.specific) {
    box.append(list('Only for ' + client.name + ' (' + steps.length + ')', steps.map(step => {
      const entry = step.entry ? ' · ' + JSON.stringify(step.entry) : '';
      return opLabel(step) + entry;
    }), true));
  }
  return box;
}

const routes = [
  { op: 'acquire', title: 'Core-managed acquisition', managed: 'Yes',
    verifies: 'Every download and extracted member against the qualified SHA-256, and the tool version it reads back',
    removes: 'The folder Core made, with its receipt; configuration changes are restored from the prior value where the recipe provides a restore' },
  { op: 'upstream-installer', title: 'Upstream installer program', managed: 'No',
    verifies: 'The installer program’s SHA-256 at review. Not what it installs.',
    removes: 'Nothing the installer wrote. Removal releases only Core’s record.' },
  { op: 'upstream-setup', title: 'Pinned upstream setup', managed: 'The clone only',
    verifies: 'The clone is exactly the pinned commit before the command runs. Not what the command writes.',
    removes: 'The clone and its marker. What the command wrote elsewhere stays.' },
];

/** Compares the managed, upstream-installer and pinned-setup routes, marking the ones this plan uses. */
export function renderRoutes(plan) {
  const steps = Array.isArray(plan) ? plan : [];
  const box = node('details', null, 'ix-tool-card');
  box.open = true;
  box.append(node('summary', 'Compare setup routes'));
  box.append(hint('How Core treats each route, from Core’s documentation. Core’s own answer for a prepared review is shown by Check this computer.'));
  for (const route of routes) {
    const used = steps.filter(step => step.op === route.op);
    const detail = used.map(step => step.op === 'upstream-setup'
      ? [step.repository + ' at ' + step.commit, 'into ' + step.into, 'runs ' + command(step.command), step.needs?.length ? 'needs ' + step.needs.join(', ') : null].filter(Boolean).join(' · ')
      : step.op === 'upstream-installer' ? command(step.argv) + ' · approval ' + step.approval : (step.aiSetup ?? '') + ' · ' + step.cell).join('; ');
    box.append(node('h4', route.title), facts([
      ['In this plan', used.length ? used.length + ' step' + (used.length === 1 ? '' : 's') + ' · ' + detail : 'Not used'],
      ['Approval', used.length ? [...new Set(used.map(step => step.approval ?? (step.op === 'acquire' ? 'part of the reviewed install' : null)))].filter(Boolean).join(', ') : null],
      ['Managed by Core', route.managed], ['What Core verifies', route.verifies], ['What Core can later remove', route.removes],
    ]));
  }
  return box;
}
