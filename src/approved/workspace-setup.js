import { action, download, facts, field, fileField, hint, input, node, readStored, section, store } from './dom.js';
import { setupMessage, setupRequest } from './setup-host.js';

export function workspaceSetup(api) {
  const key = 'aih-workbench-declaration:' + api.workspace.key;
  let text = readStored(key, '');
  let attempt = 0;
  const panel = node('details', null, 'ix-evidence-fold');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  const send = (workspaceAction, fields = {}, value = text) =>
    setupRequest('workspace', { workspaceAction, text: value, ...fields }, api.signal);

  function save(value) {
    text = value;
    if (!store(key, value)) api.status('This browser could not retain the workspace declaration. Download a sharing copy.');
  }

  function render(result) {
    if (result.status !== 'ok' || !result.value.workspace) {
      output.replaceChildren(hint(result.status === 'ok' ? 'This file declares no supported workspace.' : setupMessage(result)));
      return;
    }
    const { workspace, revision, members, unsupported } = result.value;
    output.replaceChildren(facts([
      ['Workspace', workspace.label ?? workspace.id],
      ['Declaration revision', revision],
      ['Configured project folder', api.workspace.project ?? 'Unavailable'],
    ]));
    if (unsupported?.length) output.append(hint('This declaration contains records this Workbench cannot edit.'));
    for (const member of members) {
      const path = input(member.bindings[0]?.checkout.root ?? '.', () => { preview.replaceChildren(); });
      const preview = node('div', null, 'ix-stack');
      preview.setAttribute('role', 'status');
      const check = action('Check checkout for ' + (member.label ?? member.id), async () => {
        check.disabled = true;
        const selectedPath = path.value;
        preview.replaceChildren(hint('Reading the local Git identity…'));
        try {
          const checked = await send('check', { memberId: member.id, path: selectedPath });
          if (api.signal.aborted || path.value !== selectedPath) return;
          if (checked.status !== 'ok' || checked.value.outcome === 'refused') {
            preview.replaceChildren(hint(checked.value?.refusal?.message ?? setupMessage(checked)));
            return;
          }
          const { observed, reasons, observationSha256 } = checked.value;
          const identity = facts([
            ['Observed checkout', observed.root],
            ['Observed revision', observed.revision],
            ['Match', reasons.length ? reasons.join(', ') : 'Matches the declared repository'],
          ]);
          if (reasons.length) {
            preview.replaceChildren(identity, hint('Choose a checkout that matches the declaration before binding it here.'));
            return;
          }
          const bind = action('Bind this checkout', async () => {
            bind.disabled = true;
            try {
              const bound = await send('bind', { memberId: member.id, path: selectedPath, confirmation: { observationSha256, reasons } });
              if (api.signal.aborted) return;
              if (bound.status === 'ok') {
                save(bound.text);
                render(bound);
                api.status('Checkout bound to this workspace.');
              } else preview.replaceChildren(hint(setupMessage(bound)));
            } catch {
              if (!api.signal.aborted) preview.replaceChildren(hint('Could not bind the checkout.'));
            }
          }, true);
          preview.replaceChildren(identity, bind);
        } catch {
          if (!api.signal.aborted) preview.replaceChildren(hint('Could not check the checkout.'));
        } finally {
          check.disabled = false;
        }
      });
      const verify = action('Verify saved bindings', async () => {
        verify.disabled = true;
        try {
          const checked = await send('verify', { path: path.value });
          if (!api.signal.aborted) render(checked);
        } catch {
          if (!api.signal.aborted) preview.replaceChildren(hint('Could not verify the saved binding.'));
        } finally {
          verify.disabled = false;
        }
      });
      const bound = member.bindings.map(binding => hint(binding.checkout.root + ' · ' + binding.status));
      output.append(section(member.label ?? member.id, hint(member.identity),
        ...(bound.length ? bound : [hint('No checkout is bound.')]),
        field('Checkout path within the configured project', path), check, ...(bound.length ? [verify] : []), preview));
    }
    output.append(action('Export workspace for sharing', async () => {
      try {
        const exported = await send('export');
        if (api.signal.aborted) return;
        if (exported.status !== 'ok') return api.status(setupMessage(exported));
        download('workbench-workspace.json', exported.text);
      } catch {
        if (!api.signal.aborted) api.status('Could not export the workspace declaration.');
      }
    }));
  }

  async function open(candidate, remember) {
    const began = ++attempt;
    output.replaceChildren(hint('Opening the workspace declaration…'));
    try {
      const result = await send('read', {}, candidate);
      if (began !== attempt || api.signal.aborted) return;
      if (remember && result.status === 'ok' && result.value.workspace) save(candidate);
      render(result);
    } catch {
      if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('Could not open the workspace declaration.'));
    }
  }
  panel.append(node('summary', 'Workspace declaration'),
    fileField('Open workspace declaration', '.json,application/json', async file => {
      if (file.size > 2 * 1024 * 1024) throw Error('Choose a workspace declaration smaller than 2 MiB.');
      await open(await file.text(), true);
    }, api.status), output);
  if (text) void open(text, false);
  return panel;
}
