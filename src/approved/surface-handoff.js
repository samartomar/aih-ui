import { facts, hint, section } from './dom.js';

/** What travels to another surface, and whether this one has a connected local Core to prepare and apply it. */
export function surfaceHandoff(api, files) {
  const { draft } = api;
  const state = hint('Checking the local Core connection…');
  state.setAttribute('role', 'status');
  fetch(api.role === 'individual' ? '/api/approved-personal' : '/api/approved-enterprise', { signal: api.signal, cache: 'no-store' })
    .then(response => response.json()).then(value => {
      state.textContent = value.status === 'configured' ? 'Connected local Core: ' + value.project
        : 'Connected local Core required. ' + (value.reason ?? 'Open this setup on a host with a project folder.');
    }).catch(() => { if (!api.signal.aborted) state.textContent = 'Connected local Core required. The host did not answer.'; });
  return section('Continue on another surface', state, facts([
    ['CLI targets', draft.clients.join(', ') || 'None'], ['Scope', draft.scope],
    ['Exact Catalog items', draft.items.join(', ') || 'None'],
    ['Ordinary inputs', Object.keys(draft.inputValues ?? {}).length ? JSON.stringify(draft.inputValues) : 'None'],
  ]), hint('Export the setup here and open it on the other surface. Private values never travel in the file.'), files);
}
