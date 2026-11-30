import { action, facts, fileField, hint, node } from './dom.js';
import { fileBytes, setupMessage, setupRequest } from './setup-host.js';

// Checks one content record alone first, then against the files it describes.
export function recordCheck(api) {
  const fold = node('details', null, 'ix-evidence-fold');
  const output = node('div', null, 'ix-stack');
  output.setAttribute('role', 'status');
  let record, files = [], attempt = 0;
  const alone = action('Check this record alone', () => check(false));
  const withFiles = action('Check this record with its files', () => check(true));
  const chosen = hint('No item files supplied.');
  const folder = node('input');
  folder.type = 'file';
  folder.setAttribute('webkitdirectory', '');
  folder.addEventListener('change', async () => {
    const picked = [...folder.files];
    folder.value = '';
    if (picked.length > 512) { chosen.textContent = 'Choose a folder with at most 512 files.'; return; }
    try {
      files = await Promise.all(picked.map(async file => ({ path: file.webkitRelativePath.split('/').slice(1).join('/'), bytes: await fileBytes(file, 2 * 1024 * 1024) })));
      chosen.textContent = files.length + ' item files supplied.';
    } catch (error) { files = []; chosen.textContent = error.message; }
    update();
  });
  const update = () => { alone.disabled = !record; withFiles.disabled = !record || !files.length; };
  async function check(supplied) {
    const began = ++attempt;
    output.replaceChildren(hint('Checking the record with Catalog…'));
    try {
      const value = await setupRequest('check-record', { record, ...(supplied && { files }) }, api.signal);
      if (began !== attempt || api.signal.aborted) return;
      if (value.status !== 'ok') { output.replaceChildren(hint(setupMessage(value))); return; }
      const { problems, pathReferences = [], status, reason } = value.record;
      const list = node('ul');
      for (const problem of problems) list.append(node('li', [problem.path, problem.message ?? problem.reason].filter(Boolean).join(' · ')));
      const references = node('ul');
      for (const row of pathReferences) references.append(node('li', [row.item, row.sourcePath, row.path].join(' · ')));
      output.replaceChildren(facts([['Checked', value.stage === 'files' ? 'Record and item files' : 'Record alone'], ['Catalog result', status], ['Reason', reason],
        ['Framework', value.framework], ['Format', value.schema], ['Items', value.items == null ? null : String(value.items)],
        ['Files supplied', String(value.supplied ?? 0)], ['Problems', String(problems.length)], ['Unresolved path references', String(pathReferences.length)]]),
      ...(problems.length ? [node('h4', 'Problem paths'), list] : []),
      ...(pathReferences.length ? [node('h4', 'References outside the recorded files'), references] : []),
      hint(value.stage === 'files' ? 'A browser does not report file modes, so each file takes the mode its record declares.'
        : 'A record alone proves its shape and recorded digests. Supply its files to compare their bytes.'));
    } catch { if (began === attempt && !api.signal.aborted) output.replaceChildren(hint('Catalog could not check this record.')); }
  }
  const label = node('label', null, 'ix-field');
  label.append(node('span', 'Item files folder'), folder);
  fold.append(node('summary', 'Check a content record and its files'),
    fileField('Content record', '.json,application/json', async file => { record = await fileBytes(file, 2 * 1024 * 1024); output.replaceChildren(); update(); }, api.status),
    alone, label, chosen, withFiles, output);
  update();
  return fold;
}
