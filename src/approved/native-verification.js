import { facts, field, fileField, hint, node } from './dom.js';

export const platformText = platform => platform
  ? [platform.os, platform.arch, platform.execution, platform.osRelease].filter(Boolean).join(' · ')
  : null;

const scopeDetail = {
  none: 'No native proof was established.',
  'bundled-mechanism': 'Only Core’s bundled fixture was checked.',
  'test-configuration': 'The result covers the supplied test configuration.',
  'production-configuration': 'The result covers the exact supplied production configuration.',
};
const modeName = mode => mode === 'candidate-smoke' ? 'Candidate smoke' : 'Admitted definitions only';
const current = value => value ?? 'Unknown';

async function post(path, body, signal) {
  const response = await fetch('/api/native-verification-' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, signal,
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.diagnostics?.[0]?.message ?? 'The native verification request failed.');
  return answer;
}

function selectionComparison(result, definition) {
  if (!definition) return 'No definition selected.';
  if (!result.adapter) return 'The result does not identify a definition.';
  const matches = result.adapter.id === definition.id && result.client.id === definition.client &&
    result.admission === (definition.state === 'candidate' ? 'candidate-smoke' : 'admitted') &&
    platformText(result.platform) === platformText(definition.platform) &&
    definition.clientVersions.includes(result.client.observedVersion);
  return matches ? 'The reported ID, tool, platform, version and mode match. Exact definition identity is unknown.' :
    'The reported ID, tool, platform, version or mode differs from the selection.';
}

function resultView({ result, sha256 }, definition) {
  const limits = result.limits;
  const finite = limits.finite;
  const view = node('div', null, 'ix-stack');
  view.append(node('h5', 'Imported result'), facts([
    ['Status', result.status], ['Code', result.code], ['Reason', result.reason],
    ['Completion', result.completion ?? 'Not reached'], ['Verdict', result.verdict], ['Proof scope', result.proofScope],
    ['Tool', result.client.id ?? 'Unidentified'], ['Tool version', result.client.observedVersion ?? 'Not observed'],
    ['Observed platform', platformText(result.platform) ?? 'Not observed'], ['Definition', result.adapter?.id ?? 'Not identified'],
    ['Reported definition SHA-256', result.adapter?.sha256 ?? 'Not reported'],
    ['Admission mode', modeName(result.admission)], ['Selection comparison', selectionComparison(result, definition)],
    ['Reported Core version', result.package.version], ['Result file SHA-256', sha256],
    ['Configuration bundle', result.content?.bundleId], ['Staged configuration digest', result.content?.stagedConfigurationDigest],
  ]));
  if (result.authenticationMode === 'signed-in-profile') {
    view.append(facts([['Signed-in profile check', result.profileVerification]]),
      hint('The profile check covers the signed-in identity, model and cleanup. The full native verification verdict is reported separately.'));
  } else {
    view.append(hint(scopeDetail[result.proofScope]));
  }
  if (result.client.requestedModel) {
    const observed = result.sessions.map(session => [
      `Observed model for session ${session.index}`, session.observedModel ?? 'Not observed',
    ]);
    view.append(node('h5', 'Model selection'), facts([
      ['Requested model', result.client.requestedModel],
      ...(observed.length ? observed : [['Observed session model', 'Not observed']]),
    ]));
  }
  view.append(node('h5', 'Cleanup and isolation'), facts([
    ['Process cleanup', result.cleanup.processes], ['File cleanup', result.cleanup.files],
    ['Retained cell', result.cleanup.retainedCell], ['Surviving processes', result.survivingProcesses.length],
    ['Sandbox', result.security.sandbox.level], ['Sandbox mechanism', result.security.sandbox.mechanism],
    ['Sandbox reason', result.security.sandbox.reason], ['Host-secret isolation', result.security.hostSecretIsolation.outcome],
    ['Host-secret isolation reason', result.security.hostSecretIsolation.reason],
  ]));
  view.append(node('h5', 'Limits and recorded usage'), facts([
    ['Time budget (ms)', limits.budgetMs], ['Elapsed (ms)', limits.elapsedMs], ['Sessions started', limits.sessionsStarted],
    ['Evidence bytes observed', limits.observedBytes], ['Evidence truncated', limits.evidenceTruncated ? 'Yes' : 'No'],
    ['Max turns', finite?.maxTurns ?? 'Not reported'], ['Turns used', current(finite?.turns)],
    ['Max estimated cost (USD)', finite?.maxEstimatedCostUsd ?? 'Not reported'],
    ['Estimated cost (USD)', current(finite?.estimatedCostUsd)],
  ]));
  const stages = node('ul');
  for (const stage of result.stages) stages.append(node('li', [stage.id, stage.outcome, stage.reason].filter(Boolean).join(' · ')));
  const details = node('details');
  details.append(node('summary', 'Verification stages and diagnostics'), stages, facts(result.diagnostics.map(row => [row.code, row.message])));
  view.append(details);
  return view;
}

export function nativeVerification(api, tool) {
  const selector = node('select');
  const selectedDefinition = node('div', null, 'ix-stack');
  const definitionsStatus = hint('Loading definitions from installed Core.');
  const importStatus = hint('');
  importStatus.setAttribute('role', 'status');
  const output = node('div');
  let definitions = [];
  let imported;
  let request = 0;

  const selection = () => definitions.find(definition => definition.client === tool.value && definition.id === selector.value);

  function showSelection() {
    const definition = selection();
    selectedDefinition.replaceChildren();
    if (!tool.value) {
      selectedDefinition.append(hint(api.data.gaps?.clients ?? 'No tool targets are available.'));
    } else if (selector.disabled) {
      selectedDefinition.append(hint('Installed Core has no verification definition for the selected tool.'));
    } else if (definition) {
      const { state, platform, clientVersions, client, isolationMechanism, modelOption } = definition;
      const candidate = state === 'candidate';
      const signedIn = definition.authenticationMode === 'signed-in-profile';
      selectedDefinition.append(facts([
        ['Target platform', platformText(platform)], ['Required tool version', clientVersions.join(', ')],
        ['Definition state', candidate ? 'Candidate' : 'Admitted'],
      ]), hint(candidate
        ? 'This definition requires --candidate-smoke. A smoke run does not change admission.'
        : 'An admitted definition still requires an authorized run on the selected platform.'));
      if (candidate && platform.os === 'win32' && isolationMechanism === 'none') {
        selectedDefinition.append(hint(signedIn
          ? 'This check verifies two signed-in sessions and cleanup. Windows provides process and file hygiene evidence only.'
          : 'This Windows candidate provides hygiene evidence only. It has no whole-client isolation, so that evidence remains incomplete and unverified.'));
      }
      if (/^[a-z][a-z0-9-]*$/.test(client)) {
        const turns = node('input');
        turns.type = 'number';
        turns.min = 2;
        turns.step = 1;
        const cost = node('input');
        cost.type = 'number';
        cost.step = 'any';
        const model = modelOption === 'claude-opus-5-5' ? node('select') : null;
        model?.append(new Option('Default for this tool', ''), new Option('Claude Opus 5.5', modelOption));
        const command = node('pre');
        const identityArgument = signedIn ? '--signed-in-profile "%CLAUDE_CONFIG_DIR%"' : '--host-bindings verification-bindings.json';
        const update = () => {
          const totalTurns = Number(turns.value);
          const estimatedCost = Number(cost.value);
          const modelArgument = model && model.value === modelOption ? ` --model ${modelOption}` : '';
          if (signedIn && !modelArgument) {
            command.textContent = 'Select the exact model to verify.';
            return;
          }
          command.textContent = Number.isSafeInteger(totalTurns) && totalTurns >= 2 &&
            estimatedCost / 2 > 0 && estimatedCost <= Number.MAX_SAFE_INTEGER
            ? `aih verify-client ${client}${candidate ? ' --candidate-smoke' : ''} ${identityArgument}${modelArgument} --max-turns ${totalTurns} --max-estimated-cost-usd ${estimatedCost} --json > native-verification.json`
            : 'Enter the authorized turn and estimated cost totals to show the command.';
        };
        turns.addEventListener('input', update);
        cost.addEventListener('input', update);
        model?.addEventListener('change', update);
        update();
        const terminal = platform.os === 'win32' ? 'Run this command in Command Prompt' : 'Run this command in a shell';
        const setup = signedIn
          ? 'Set CLAUDE_CONFIG_DIR to the verification profile used for sign-in and leave it set for the command. '
          : 'Have the operator prepare verification-bindings.json with the host bindings for that sign-in. ';
        selectedDefinition.append(hint('Start with a fresh sign-in to the tool using the verification profile in the environment that will run the check. ' +
          'Repeat the sign-in if you move to another environment. ' + setup +
          'In a dedicated guest, sign in and run the command inside the guest. ' + terminal +
          ' on the selected platform with the required tool version and authorized limits. Core can start up to two fresh sessions in one attempt. The cost threshold is an estimate and can be exceeded.'));
        if (model) selectedDefinition.append(field('Requested model', model));
        selectedDefinition.append(field('Authorized max turns', turns), field('Authorized max estimated cost (USD)', cost), command);
      }
    }
    if (imported) output.replaceChildren(resultView(imported, definition));
  }

  function refreshDefinitions() {
    selector.replaceChildren(new Option('Choose a definition', ''), ...definitions.filter(definition => definition.client === tool.value)
      .map(definition => new Option(`${definition.state} · ${platformText(definition.platform)} · ${definition.id}`, definition.id)));
    selector.disabled = selector.children.length === 1;
    selector.value = '';
    showSelection();
  }

  selector.disabled = true;
  selector.addEventListener('change', showSelection);
  tool.addEventListener('change', refreshDefinitions);
  post('definitions', '{}', api.signal).then(answer => {
    if (api.signal.aborted) return;
    definitions = answer.definitions;
    definitionsStatus.textContent = `Definitions published by installed Core ${answer.version}. Core chooses the definition from the exact platform running the check.`;
    refreshDefinitions();
  }).catch(error => { if (!api.signal.aborted) definitionsStatus.textContent = error.message; });

  const file = fileField('Core verification result JSON', '.json,application/json', async file => {
    const attempt = ++request;
    imported = undefined;
    output.replaceChildren();
    importStatus.textContent = '';
    try {
      const answer = await post('result', file, api.signal);
      if (api.signal.aborted || attempt !== request) return;
      imported = answer;
      output.replaceChildren(resultView(imported, selection()));
      importStatus.textContent = `${file.name} · Format checked by installed Core. The source has not been authenticated.`;
    } catch (error) {
      if (!api.signal.aborted && attempt === request) importStatus.textContent = error.message;
    }
  }, message => { if (!api.signal.aborted) importStatus.textContent = message; });
  const panel = node('section', null, 'ix-section ix-stack');
  panel.append(node('h4', 'Native verification run'), definitionsStatus, field('Verification definition', selector), selectedDefinition,
    hint('After verification, bring back only the result JSON. Keep the original file as the run record.'), file, importStatus, output);
  return panel;
}
