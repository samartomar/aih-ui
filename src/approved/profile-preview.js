import { action, checkbox, facts, hint, node, section } from './dom.js';
import { planFindings } from './operation-review.js';
import { setupMessage, setupRequest } from './setup-host.js';
import { planResult } from './setup-plan.js';

export const stateLabel = {
  eligible: 'Allowed', stale: 'Allowed, saved revision is stale', blocked: 'Blocked', missing: 'Unavailable',
};

const bytes = text => new TextEncoder().encode(text).length;

/** Where a companion file is applied, for the role reading the Profile. */
export function companionPlacement(role, allowPersonal) {
  if (role === 'individual') {
    return 'Added to your setup’s supporting files when you use the Profile, and to the setup file you export. The Individual setup does not write it into a project.';
  }
  if (role === 'enterprise') {
    return allowPersonal
      ? 'Added to your setup’s supporting files. The separate personal-file review can then place it in the project as workbench-personal/<file name>.'
      : 'Added to your setup’s supporting files. The current organization policy permits no personal project files, so nothing is written to the project.';
  }
  return 'An Enterprise Admin does not apply a Profile. A member receives a file only if the published policy lists it.';
}

/** Which companion files travel with a Profile, whether each travels, and where each is applied. */
export function renderCompanions(api, profile, { onChoose } = {}) {
  const files = profile.files ?? [];
  if (!files.length) return null;
  const box = section('Companion files');
  box.append(hint('Nothing travels with a shared or exported Profile unless you tick it. Every file is unticked until you choose.'));
  for (const file of files) {
    box.append(facts([
      ['File', file.name], ['Size', bytes(file.text) + ' bytes'],
      ['Travels with the Profile', 'No, until you tick Include ' + file.name + ' in the export or share preview'],
      ['Applied when you use the Profile', companionPlacement(api.role, api.published?.selection?.allowPersonal === true)],
    ]));
  }
  if (onChoose) box.append(action('Choose what travels', onChoose));
  return box;
}

/** Every saved choice with its state, so a stale or unavailable one is visible before reuse. */
export function renderReuseCheck(choices, label) {
  const rows = [...choices.items.map(choice => ({ kind: 'Catalog item', choice })), ...choices.clients.map(choice => ({ kind: 'CLI target', choice }))];
  const counts = new Map();
  for (const { choice } of rows) counts.set(choice.state, (counts.get(choice.state) ?? 0) + 1);
  const box = section('Reuse check');
  box.setAttribute('role', 'group');
  box.append(hint(rows.length + ' saved choices · ' + [...counts].map(([state, count]) => count + ' ' + (stateLabel[state] ?? state).toLowerCase()).join(' · ')));
  const list = node('ul');
  for (const { kind, choice } of rows) {
    list.append(node('li', [kind, label(choice), stateLabel[choice.state] ?? choice.state, choice.reason].filter(Boolean).join(' · ')));
  }
  box.append(list);
  return box;
}

function permitted(api, item, client) {
  const allowed = api.data;
  return allowed.items.some(entry => entry.id === item.id) && (!allowed.itemClients || allowed.itemClients[item.id]?.includes(client) === true);
}

/** Why this outcome is only a preview, from what Catalog reported as blocking. A name that does not resolve is a warning, not a cause. */
export function previewOutcome(result) {
  const findings = planFindings(result);
  const at = findings.findIndex(part => part.textContent === 'Blocking');
  const causes = at < 0 ? [] : [...findings[at + 1].children].map(row => row.textContent);
  if (result.status === 'ok') return 'Preview only. Nothing was written. Applying these changes needs a reviewed project change in Preview and verify.';
  const reason = result.status === 'incomplete' ? 'The Catalog plan is incomplete, so Core would not apply it as it stands. ' +
      (causes.length ? 'Cause: ' + causes.join('; ') + '. ' : 'Catalog reported no cause. ')
    : String(setupMessage(result) ?? 'The preview is unavailable.') + ' ' + (causes.length ? 'Cause: ' + causes.join('; ') + '. ' : '');
  return 'Preview only. ' + reason + 'Nothing was written.';
}

/**
 * One read-only preview for the selected CLI targets: the Profile's allowed and blocked members, what is
 * omitted and why, and the planned effects, with a plain reason when the outcome can only be previewed.
 */
export function renderProfileEffects(api, profile, choices, label) {
  const panel = node('details', null, 'ix-evidence-fold');
  panel.append(node('summary', 'Preview the Profile effects'));
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const selected = new Set(choices.clients.filter(choice => choice.state !== 'missing').map(choice => choice.id));
  const targets = node('fieldset', null, 'ix-tool-list');
  targets.append(node('legend', 'Preview for selected CLI targets'));
  for (const choice of choices.clients) {
    const control = checkbox(label(choice) + (choice.state === 'eligible' ? '' : ' · ' + stateLabel[choice.state].toLowerCase()), selected.has(choice.id), checked => {
      if (checked) selected.add(choice.id);
      else selected.delete(choice.id);
      run.disabled = !selected.size;
    });
    control.querySelector('input').disabled = choice.state === 'missing';
    targets.append(control);
  }
  const run = action('Preview for selected CLI targets', async () => {
    const chosen = choices.clients.filter(choice => selected.has(choice.id));
    if (!chosen.length) return;
    run.disabled = true;
    output.replaceChildren(hint('Checking the published Catalog profiles…'));
    try {
      const sections = [];
      for (const choice of chosen) {
        const client = choice.catalogItem ?? api.fullData?.clients?.find(entry => entry.id === choice.id) ?? api.data.clients.find(entry => entry.id === choice.id) ?? { id: choice.id, name: choice.id };
        const members = choices.items.map(member => ({ member, allowed: Boolean(member.catalogItem) && choice.state === 'eligible' && permitted(api, member.catalogItem, choice.id) }));
        // Policy permits a member for this target; the Catalog may still have no placement for it on that CLI.
        const incompatible = new Map();
        const candidates = members.filter(entry => entry.allowed).map(entry => entry.member);
        if (candidates.length) {
          const fit = await setupRequest('inspect-fit', { ids: candidates.map(member => member.catalogItem.id), client: choice.id, scope: api.draft.scope }, api.signal);
          if (api.signal.aborted) return;
          for (const member of candidates) {
            const answer = fit.fits?.[member.catalogItem.id];
            // 'incomplete' means placeable once the names it uses are included; the plan reports that, so it is not a block.
            if (answer && answer.available === false && answer.reason !== 'incomplete') incompatible.set(member.id, 'The Catalog has no placement for this item on ' + (client.name ?? choice.id) + ' (' + (answer.reason ?? 'none') + ').');
          }
        }
        const allowed = candidates.filter(member => !incompatible.has(member.id));
        const blocked = [...members.filter(entry => entry.member.catalogItem && !entry.allowed).map(entry => entry.member),
          ...candidates.filter(member => incompatible.has(member.id)).map(member => ({ ...member, reason: incompatible.get(member.id) }))];
        const missing = members.filter(entry => !entry.member.catalogItem).map(entry => entry.member);
        const block = node('div', null, 'ix-stack');
        let result = { status: 'unavailable', reason: choice.state === 'eligible' ? 'No allowed member to plan.' : choice.reason ?? 'This CLI target is not available.' };
        if (choice.state === 'eligible' && allowed.length) {
          result = await setupRequest('preview-selections', { ids: allowed.map(member => member.catalogItem.id), client: choice.id, scope: api.draft.scope }, api.signal);
        }
        if (api.signal.aborted) return;
        const planned = Array.isArray(result.plan) ? result.plan : [];
        const omitted = [...(result.missing ?? []), ...(result.unavailable ?? [])];
        const unresolved = (result.references ?? []).filter(reference => reference.kind === 'name' && !reference.means);
        const paths = (result.references ?? []).filter(reference => reference.kind === 'path');
        block.append(node('h4', client.name ?? choice.id), facts([
          ['Allowed members', String(allowed.length)], ['Blocked members', String(blocked.length)],
          ['Omitted', String(blocked.length + missing.length + omitted.length)], ['Planned effects', String(planned.length)],
        ]));
        const lists = [['Allowed members', allowed.map(member => label(member))],
          ['Blocked members', blocked.map(member => label(member) + ' · ' + member.reason)],
          ['Not in the loaded Catalog', missing.map(member => label(member) + ' · ' + member.reason)],
          ['Omitted from the plan by Catalog', omitted.map(entry => [entry.item ?? entry.path, entry.reason ?? entry.detail].filter(Boolean).join(' · '))],
          ['Names used by selected items that this Profile does not include', unresolved.map(reference => reference.item + ' uses ' + reference.name)],
          ['Files used by selected items that are outside their own files', paths.map(reference => [reference.item, reference.path].filter(Boolean).join(' uses '))]];
        for (const [title, rows] of lists) {
          if (!rows.length) continue;
          const details = node('details');
          details.open = true;
          details.append(node('summary', title + ' (' + rows.length + ')'), ...rows.map(row => node('p', row, 'ix-hint')));
          block.append(details);
        }
        const outcome = previewOutcome(result);
        block.append(hint(outcome), planResult({ name: client.name ?? choice.id }, result));
        sections.push(block);
      }
      output.replaceChildren(...sections);
    } catch {
      if (!api.signal.aborted) output.replaceChildren(hint('The Catalog placement preview could not be read.'));
    } finally {
      run.disabled = !selected.size;
    }
  });
  panel.append(hint('This preview shows Catalog placements. Installation requires its own project review.'), targets, run, output);
  return panel;
}
