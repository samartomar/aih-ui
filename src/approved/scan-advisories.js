import { action, checkbox, hint, node, section } from './dom.js';

const states = { vulnerable: 'Vulnerable', 'none-known': 'None known', 'not-checked': 'Not checked' };
const describe = dependency => [dependency.ecosystem, dependency.name, dependency.version ?? 'No version declared', dependency.file].filter(Boolean).join(' · ');

/**
 * Known advisories are a separate, live and unsigned question from a saved assessment. The declared
 * dependency list is always local. A live check sends only name, ecosystem and exact version, and
 * for private content only when the person also chooses that.
 */
export function advisoryPanel({ dependencies, published, check, signal, labels = {} }) {
  const status = hint('');
  status.setAttribute('role', 'status');
  const list = node('ul', null, 'ix-evidence-files');
  const privateChoice = published ? null : checkbox('Also send the exact public versions of these dependencies to OSV for this private content', false, () => {});
  const state = node('p', null, 'ix-hint');
  // Where a check would go is read from the host, never assumed: its operator can point it at another service.
  const target = hint('Reading where a live check would send them…');
  let blocked = true, ready = Promise.resolve();
  const run = action(labels.run ?? 'Check live OSV advisories', async () => {
    await ready;
    if (blocked) { status.textContent = 'Where a live check would send them is not known yet, so nothing is sent.'; return; }
    const includePrivate = privateChoice?.querySelector('input').checked === true;
    if (!published && !includePrivate) {
      status.textContent = 'This is private content. Nothing is sent unless you choose to send its dependency names and versions.';
      return;
    }
    run.disabled = true;
    status.textContent = 'Checking live advisories…';
    try {
      const result = await check({ confirmed: true, includePrivate });
      if (signal?.aborted) return;
      if (result.status && result.status !== 'ok') throw new Error(result.reason ?? 'The advisory check did not run.');
      status.textContent = 'Live dependency check · ' + result.checkedAt + (result.sentTo ? ' · sent to ' + result.sentTo : '');
      const counts = Object.fromEntries(Object.keys(states).map(name => [name, result.results.filter(row => row.state === name).length]));
      state.textContent = Object.entries(states).map(([name, label]) => label + ' ' + counts[name]).join(' · ') + '. Not checked does not mean no known advisories.';
      list.replaceChildren(...result.results.map(row => {
        const item = node('li', describe(row) + ' · ' + (states[row.state] ?? row.state) + (row.reason ? ' · ' + row.reason : ''));
        for (const advisory of row.advisories ?? []) {
          item.append(hint([advisory.id, advisory.severity, advisory.summary, advisory.fixedIn ? 'Fixed in ' + advisory.fixedIn : null].filter(Boolean).join(' · ')));
        }
        return item;
      }));
    } catch (error) {
      if (!signal?.aborted) status.textContent = error.message;
    } finally { run.disabled = false; }
  });
  ready = fetch('/api/scan-environment', { signal }).then(response => response.json()).then(environment => {
    const where = environment?.advisory;
    if (where?.status === 'ok' && typeof where.origin === 'string') {
      blocked = false;
      target.textContent = where.custom
        ? 'This host’s operator set the advisory service. A live check sends names, ecosystems and exact versions to ' + where.origin + ', not to OSV.'
        : 'A live check sends names, ecosystems and exact versions to OSV at ' + where.origin + '.';
    } else target.textContent = where?.reason ?? 'Where a live check would send them could not be read, so none is offered.';
  }, () => { target.textContent = 'Where a live check would send them could not be read, so none is offered.'; });
  list.replaceChildren(...dependencies.map(dependency => node('li', describe(dependency) + ' · Not checked · no live lookup yet')));
  return section('Live dependency advisories',
    hint(published
      ? 'This assessment is of published content. A live check sends dependency names, ecosystems and exact versions to OSV. The saved assessment and its score stay unchanged.'
      : 'This is private content. The dependency list above stays on this machine and nothing is sent to an advisory service by default. A live check is available only if you choose to send names and exact versions.'),
    target, ...(privateChoice ? [privateChoice] : []), run, status, state, list);
}
