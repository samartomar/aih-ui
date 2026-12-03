import { sourceFacts } from './policy-decisions.js';
import { action, checkbox, downloadJson, facts, field, hint, input, node, section } from './dom.js';
import { planFindings, reviewEffects } from './operation-review.js';
import { reviewFacts } from './recipe-setup.js';

const list = rows => {
  const view = node('ul');
  for (const row of rows) view.append(node('li', row));
  return view;
};
export const note = result => result.reason ?? result.code ?? result.status;
export const diagnostics = result => (result.diagnostics ?? []).map(entry => hint([entry.path, entry.message ?? entry.reason ?? entry.code].filter(Boolean).join(' · ')));

/**
 * One reviewed change with its own session: prepare, inspect, resolve, approve and the outcome of every step.
 * `request(options)` reads the page once, when Prepare starts. A review that answers an earlier page state is
 * cancelled instead of shown.
 */
export function reviewedChange(api, { output, status, update, request, labels, transport, onApplied, editable = true }) {
  const enterprise = api.role === 'enterprise';
  const endpoint = enterprise ? '/api/approved-enterprise' : '/api/approved-personal';
  const session = crypto.randomUUID();
  let working = false, active, intent = 0, entered = [];

  async function post(path, body, detached = false) {
    const address = transport?.(path, body) ?? { url: endpoint + path, body };
    const response = await fetch(address.url, {
      method: 'POST', ...(detached ? { keepalive: true } : path !== '-prepare' && { signal: api.signal }),
      headers: { 'content-type': 'application/json', 'x-aih-client': session }, body: JSON.stringify(address.body),
    });
    return response.json();
  }
  const binding = result => ({ id: result.id, reviewDigest: result.review.reviewDigest });

  async function invalidate(detached = false) {
    const previous = active;
    active = undefined;
    if (previous) return post('-cancel', binding(previous), detached).catch(() => undefined);
  }

  function reset() {
    intent++;
    entered = [];
    output.replaceChildren();
    status.textContent = '';
    void invalidate();
    update();
  }

  function hold(value) {
    working = value;
    update();
  }

  // Values entered because Core named them as missing join the settings the page already holds.
  function withEntered(values = {}) {
    const merged = { ...values };
    for (const { item, name, secret, value } of entered) {
      const key = secret ? 'privateInputs' : 'inputs';
      merged[key] = { ...merged[key], [item]: { ...merged[key]?.[item], [name]: value } };
    }
    return merged;
  }

  async function prepare(options = {}) {
    if (working) return;
    let built;
    try { built = request(options); } catch (error) { status.textContent = error.message; return; }
    const preparedAt = intent;
    const values = () => withEntered(built.values?.());
    hold(true);
    output.replaceChildren();
    status.textContent = '';
    try {
      await invalidate();
      const result = await post('-prepare', { ...built.body, ...values(), client: built.client, scope: built.scope });
      if (api.signal.aborted || preparedAt !== intent) {
        if (result.id && result.review?.reviewDigest) void post('-cancel', binding(result), true).catch(() => undefined);
        return;
      }
      show(result, built);
      for (const entry of result.entries ?? []) for (const choice of entry.choices ?? []) {
        output.append(action(choice === 'switch-off' ? 'Review switching off this item' : 'Review removing the whole plugin',
          () => prepare({ ...options, removalChoice: choice })));
      }
      output.append(...diagnostics(result));
      if (editable && result.status === 'blocked' && result.review?.conflicts?.length) showConflicts(result.review.conflicts, options);
      if (editable && result.missingInput?.item && result.missingInput.input) askFor(result.missingInput, options);
      if (!result.id || !['ready', 'partial'].includes(result.status) || !result.review?.reviewDigest) {
        status.textContent = note(result);
        return;
      }
      active = result;
      showApproval(result, values);
      status.textContent = result.status === 'partial'
        ? 'Core prepared a partial change. Review the skipped effects before deciding.' : labels.ready;
    } catch (error) {
      if (!api.signal.aborted) status.textContent = error.message;
    } finally { hold(false); }
  }

  function show(result, { client, scope, body }) {
    if (result.review) {
      const review = result.review;
      const details = node('details');
      details.append(node('summary', 'Open the full Core review'), node('pre', JSON.stringify(review, null, 2)));
      output.append(facts([['Project folder', result.project ?? body.binding], ['CLI target', result.client ?? client], ['Scope', scope],
        ['Home folder', result.home?.path],
        ['GitHub commit', result.source?.commitSha],
        ...(enterprise ? sourceFacts('Policy source at Prepare', result.source) : []), ['Core review digest', review.reviewDigest],
        ['Catalog data commit', review.plan?.data?.commit], ...reviewFacts(result)]));
      if (review.steps?.length) output.append(node('h4', 'Core reviewed changes'),
        list(review.steps.map(step => (step.sentence ?? [step.op, step.path].filter(Boolean).join(' ')) +
          (step.effect === 'already-satisfied' ? ' · already satisfied, nothing to write' : ''))));
      const effects = (result.entries ?? []).flatMap(entry => (entry.members ?? []).map(member => [member.action, member.path].filter(Boolean).join(' · ')));
      if (effects.length) output.append(list(effects));
      output.append(...reviewEffects(result), details);
    } else output.append(...reviewEffects(result));
    if (result.plan) output.append(...planFindings(result.plan));
  }

  function askFor({ item, input: name }, options) {
    const definition = api.data?.items?.find(entry => entry.itemId === item)?.inputDefinitions?.find(entry => entry.name === name);
    const secret = definition ? Boolean(definition.secret) : true;
    const value = input('', () => {});
    value.type = secret ? 'password' : 'text';
    value.autocomplete = 'off';
    value.maxLength = 4096;
    output.append(section('A setting is missing', field(name + (secret ? ' · private' : '') + ' for ' + item, value),
      action('Prepare with this value', () => {
        if (!value.value) { status.textContent = 'Enter the value first.'; return; }
        entered = [...entered.filter(entry => entry.item !== item || entry.name !== name), { item, name, secret, value: value.value }];
        void prepare(options);
      })));
  }

  function showConflicts(conflicts, options) {
    const rows = conflicts.map(conflict => {
      const choices = node('select');
      choices.append(new Option('Choose a resolution', ''));
      for (const choice of conflict.choices ?? []) {
        choices.append(new Option({ replace: 'Replace and retain the original', adopt: 'Adopt these matching bytes', skip: 'Skip this effect' }[choice] ?? choice, choice));
      }
      const existing = node('details');
      existing.append(node('summary', 'Inspect the current value'), node('pre', typeof conflict.existing === 'string'
        ? conflict.existing : JSON.stringify(conflict.existing ?? null, null, 2)));
      output.append(section([conflict.target, conflict.key, conflict.reason].filter(Boolean).join(' · '),
        ...(conflict.choices?.length ? [field('Conflict resolution', choices)] : []), existing));
      return { conflict, choices };
    });
    if (rows.some(row => row.conflict.choices?.length)) output.append(action('Prepare with these resolutions', () => {
      const resolutions = rows.filter(row => row.choices.value).map(({ conflict, choices }) => ({
        managementId: conflict.managementId, step: conflict.step, choice: choices.value, observedSha256: conflict.observedSha256,
      }));
      if (!resolutions.length) { status.textContent = 'Choose a resolution for a conflict.'; return; }
      void prepare({ ...options, resolutions });
    }));
  }

  function showApproval(result, values) {
    const home = result.home;
    let approved = false, homeConfirmation;
    const ready = () => approved && active === result && (!home || homeConfirmation);
    const sync = () => { apply.disabled = !ready(); };
    const apply = action(home ? 'Apply reviewed Codex settings change' : labels.apply, async () => {
      if (!ready() || working) return;
      active = undefined;
      hold(true);
      for (const control of controls.querySelectorAll('input, button')) control.disabled = true;
      status.textContent = '';
      try {
        const outcome = await post('-apply', { ...binding(result), ...values(), confirmed: true,
          ...(home && { homeConfirmation }), ...(result.status === 'partial' && { allowPartial: true }) });
        if (api.signal.aborted) return;
        status.textContent = outcome.status !== 'applied' ? note(outcome) : outcome.fileState === 'match' ? labels.matched : labels.applied;
        output.append(facts([['Core outcome', outcome.status], ['File check', outcome.fileState], ['Run receipt', outcome.runId],
          ['Changed since review', outcome.changed],
          ...(enterprise ? sourceFacts('Policy source at Apply', outcome.source) : [])]), ...diagnostics(outcome));
        if (outcome.runId) output.append(action('Save Core run result', () => downloadJson('workbench-run-result.json', outcome)));
        if (outcome.steps?.some(step => step.application)) output.append(node('h4', 'Step outcomes'),
          list(outcome.steps.map(step => ['Step ' + step.step, step.application, step.verification?.status,
            home && step.verification?.reason].filter(Boolean).join(' · '))));
        if (outcome.members?.length) output.append(list(outcome.members.map(member =>
          [member.path, member.outcome ?? member.application, member.check].filter(Boolean).join(' · '))));
        if (outcome.status === 'applied') onApplied?.();
      } catch {
        if (!api.signal.aborted) status.textContent = 'The host did not answer, so the outcome is unknown. Check the installed files before preparing again.';
      } finally { hold(false); }
    }, true);
    apply.disabled = true;
    const cancel = action(labels.cancel, async () => {
      if (active !== result || working) return;
      for (const control of controls.querySelectorAll('input, button')) control.disabled = true;
      const outcome = await invalidate();
      output.replaceChildren();
      status.textContent = outcome?.status === 'cancelled' ? 'Review cancelled. No changes were applied.'
        : 'Review closed. Core cancellation could not be confirmed.';
    });
    const approvalLabel = home ? 'I reviewed and approve this change to my Codex settings' :
      result.status === 'partial' ? 'I approve the changes shown in this partial review' : labels.approve;
    const approval = checkbox(approvalLabel, false, value => { approved = value; sync(); });
    const controls = section(null, approval, ...(home ? [homeApproval()] : []), apply, cancel);
    output.append(controls);

    function homeApproval() {
      const code = input('', () => {});
      Object.assign(code, { type: 'password', name: 'code', autocomplete: 'one-time-code', required: true, maxLength: 200, spellcheck: false });
      const form = node('form', null, 'ix-stack');
      form.method = 'post';
      form.action = endpoint + '-confirm-home';
      const confirm = node('button', 'Confirm changes to this home folder', 'ix-secondary');
      confirm.type = 'submit';
      form.append(hint('Switch ' + home.name + ' ' + home.direction + ' in Codex for every project opened from ' + home.path + '.'),
        hint('Enter the code the host wrote for review ' + result.review.reviewDigest.slice(0, 12) + '. The host prints the code file location when it starts.'),
        field('Home change code', code), confirm);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (active !== result || working) return;
        confirm.disabled = true;
        homeConfirmation = undefined;
        sync();
        hold(true);
        const enteredCode = code.value;
        code.value = '';
        try {
          const answer = await post('-confirm-home', { ...binding(result), home: home.path, confirmed: true, code: enteredCode });
          if (active !== result || api.signal.aborted) return;
          homeConfirmation = answer.status === 'confirmed' ? answer.homeConfirmation : undefined;
          code.setAttribute('aria-invalid', homeConfirmation ? 'false' : 'true');
          status.textContent = homeConfirmation ? 'Home folder change confirmed.' : note(answer);
        } catch (error) {
          if (active === result && !api.signal.aborted) status.textContent = error.message;
        } finally { confirm.disabled = false; hold(false); sync(); }
      });
      return form;
    }
  }

  api.signal.addEventListener('abort', () => { void invalidate(true); }, { once: true });
  return { endpoint, post, prepare, reset, hold, get working() { return working; }, get reviewing() { return Boolean(active); } };
}
