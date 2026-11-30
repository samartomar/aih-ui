import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { callServiceAsync } from './service-client.mjs';
import { writeContained } from './portable-names.mjs';

const FORMAT = 'aih-workbench-org-self-scan/1';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHELLS = ['powershell', 'posix'];
/**
 * The state of a set of results against a revision. `differs` when any result lists a file that is missing or changed, `partial` when
 * nothing differs but a result lists only some of its folder (Scan's summary of a whole repository does), `matched` only when every
 * result lists exactly its folder.
 */
export function rollup(rows) {
  const outcomes = rows.map(row => row.outcome ?? (row.matched ? 'exact' : 'differs'));
  return !rows.length ? 'empty' : outcomes.includes('differs') ? 'differs' : outcomes.includes('partial') ? 'partial' : 'matched';
}
/** A word for the shell that will run it: single quotes in both, doubled inside PowerShell, closed and reopened in POSIX sh. */
export const quoted = (value, shell) => shell === 'powershell' ? "'" + String(value).replace(/'/g, "''") + "'" : "'" + String(value).replace(/'/g, "'\\''") + "'";
/** The command a person pastes where the scanner runs. Git is told not to rewrite line endings, so the bytes it checks out are the bytes the revision holds. */
export function handoffCommand(task, shell) {
  const scope = task.path && task.path !== '.' ? './' + task.path : './';
  return ['git clone -c core.autocrlf=false ' + quoted('https://github.com/' + task.repository + '.git', shell) + ' aih-self-scan', 'cd aih-self-scan',
    'git checkout ' + task.commitSha,
    'aih-scan scan ' + quoted(scope, shell) + ' --out ' + quoted('../aih-self-scan-' + task.id.slice(0, 8), shell) + ' --origin local'];
}
const localDrive = path => process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path);

// One request, one child, stopped when it does not answer in time.
const call = (consumerDir, request, env = {}) => callServiceAsync(consumerDir, request, { env });

/**
 * An organization repository, scanned at a revision the signed-in administrator may read. The Scan
 * runs here on the revision's files, or the exact command is handed to wherever the scanner runs and
 * its output returns to the same task. Either way the results are bound to the repository by content.
 */
export function createOrgSelfScan({ consumerDir, enterpriseGithub, scanRuns, stateDirectory, env = {} }) {
  const root = stateDirectory ? join(stateDirectory, 'org-self-scan') : undefined;
  const github = enterpriseGithub?.selfScan;

  async function saveTask(task) {
    await mkdir(root, { recursive: true });
    const file = join(root, task.id + '.json');
    await writeFile(file + '.tmp', JSON.stringify(task, null, 2) + '\n');
    await rename(file + '.tmp', file);
  }
  async function loadTask(id) {
    if (!ID.test(id ?? '')) throw Object.assign(new Error('Choose a self-scan task.'), { status: 400 });
    try { return JSON.parse(await readFile(join(root, id + '.json'), 'utf8')); }
    catch { throw Object.assign(new Error('This self-scan task is not retained.'), { status: 404 }); }
  }
  async function admin(selection) {
    const revision = await github.selectRevision(selection);
    if (!revision.canPropose) throw Object.assign(new Error('Only an organization administrator can start a self-scan.'), { status: 403 });
    return revision;
  }
  const withTrees = (matches, read) => matches.map(row => {
    if (!row.matched || !row.exactFolder) return row;
    const tree = read.folders[row.folder === '.' ? '' : row.folder];
    return tree ? { ...row, repositoryTree: tree, keyIsRepositoryTree: row.scanKey === 'git-sha1:' + tree } : row;
  });
  const repoFiles = read => read.files.map(({ path, mode, sha256 }) => ({ path, mode, sha256 }));
  const summaryOf = (task, revision) => ({ repository: task.repository, commitSha: task.commitSha, rootTreeSha: task.rootTreeSha, treeSha: task.treeSha,
    path: task.path || '.', ref: task.ref, signedInAs: revision?.identity?.login ?? task.signedInAs });

  async function start({ ref, path, mode, shell }) {
    if (!root || !github) throw Object.assign(new Error('This Workbench host has no organization repository.'), { status: 503 });
    if (!['here', 'handoff'].includes(mode)) throw Object.assign(new Error('Choose to scan here or hand off the command.'), { status: 400 });
    const revision = await admin({ ref, path: path === '.' ? '' : path });
    const read = await github.revisionFiles(revision.treeSha);
    const task = { format: FORMAT, id: randomUUID(), createdAt: new Date().toISOString(), mode, status: 'pending', files: read.files.length,
      repository: revision.repository, ref: revision.ref, commitSha: revision.commitSha, rootTreeSha: revision.rootTreeSha, treeSha: revision.treeSha,
      path: revision.path, signedInAs: revision.identity.login, imports: [] };
    if (mode === 'handoff') {
      task.shell = SHELLS.includes(shell) ? shell : process.platform === 'win32' ? 'powershell' : 'posix';
      const scope = task.path || '.';
      task.command = handoffCommand(task, task.shell);
      task.expected = { repository: task.repository, commit: task.commitSha, tree: task.treeSha, path: scope, files: task.files };
      task.status = 'waiting';
      await saveTask(task);
      return { task };
    }
    if (read.unsafe?.length) {
      task.status = 'refused';
      task.unsafeNames = read.unsafe.slice(0, 20).map(row => row.path);
      task.reason = 'This revision holds ' + read.unsafe.length + ' file name' + (read.unsafe.length === 1 ? '' : 's') + ' that cannot be written to a folder safely, so nothing was written: ' +
        read.unsafe.slice(0, 5).map(row => JSON.stringify(row.path.slice(0, 120)) + ' (' + row.reason.replace('unsafe name: ', '') + ')').join('; ') + '.';
      await saveTask(task);
      return { task };
    }
    const unsupported = [...read.problems, ...read.files.filter(file => file.mode === '100755').map(file => ({ path: file.path, reason: 'executable file' }))];
    if (unsupported.length) {
      task.status = 'refused';
      task.reason = 'This revision holds ' + unsupported.length + ' entries Scan cannot read from a download (links, submodules or executable files). Use the handoff command with a clone.';
      await saveTask(task);
      return { task };
    }
    const source = join(root, task.id, 'source');
    try {
      for (const file of read.files) await writeContained(source, file.path, file.bytes);
      const run = await scanRuns.run({ folder: source, mode: 'static' });
      task.run = { runId: run.output?.runId, status: run.status, items: run.results?.length ?? 0 };
      const matched = run.output?.runId ? await call(consumerDir, { op: 'selfScanMatch', outDir: join(scanRuns.root, run.output.runId), repo: repoFiles(read) }, env) : { ok: false };
      task.matches = matched.ok ? withTrees(matched.matches, read) : [];
      task.status = run.output?.keys?.length && task.matches.length ? rollup(task.matches) : 'refused';
      if (task.status === 'refused') task.reason = !run.output?.keys?.length ? run.reason ?? 'Scan produced no result.' : 'The result could not be compared with the revision.';
      await saveTask(task);
      return { task, run };
    } finally { await rm(join(root, task.id), { recursive: true, force: true }); }
  }

  async function importResult({ task: id, folder, files }) {
    const task = await loadTask(id);
    const revision = await admin({ ref: task.commitSha, path: task.path === '.' ? '' : task.path });
    if (revision.treeSha !== task.treeSha) throw Object.assign(new Error('The pinned revision no longer resolves to the task’s tree.'), { status: 409 });
    const read = await github.revisionFiles(task.treeSha);
    let outDir;
    if (folder != null) {
      if (typeof folder !== 'string' || !isAbsolute(folder) || !localDrive(folder) || /[\u0000-\u001f]/.test(folder)) throw Object.assign(new Error('Choose an absolute folder on a local drive.'), { status: 400 });
      outDir = await realpath(folder).catch(() => { throw Object.assign(new Error('That folder could not be opened.'), { status: 400 }); });
      if (!(await stat(outDir)).isDirectory()) throw Object.assign(new Error('Choose the Scan output folder.'), { status: 400 });
    }
    const matched = await call(consumerDir, { op: 'selfScanMatch', outDir, files, repo: repoFiles(read) }, env);
    if (!matched.ok || matched.status !== 'read') throw Object.assign(new Error(matched.reason ?? 'Scan could not read this report.'), { status: 422 });
    const retained = outDir ? await call(consumerDir, { op: 'scanRetained', outDir }, env) : { results: [] };
    const results = retained.ok ? retained.results : [];
    matched.matches = withTrees(matched.matches, read);
    const outcomes = matched.matches.map(row => row.outcome ?? (row.matched ? 'exact' : 'differs'));
    const count = name => outcomes.filter(outcome => outcome === name).length;
    const entry = { at: new Date().toISOString(), results: matched.matches.length, matched: count('exact'), partial: count('partial'), differs: count('differs'),
      unmatched: matched.matches.length - count('exact'), status: rollup(matched.matches), matches: matched.matches };
    task.imports.push(entry);
    task.status = entry.status;
    task.matches = matched.matches;
    await saveTask(task);
    return { task, import: entry, results, authentication: 'Matched by content: every file a summary lists, exact or partial, is in ' + task.repository + ' at commit ' + task.commitSha +
      ' with the same SHA-256 and mode, as read through ' + revision.identity.login + '. A partial summary says nothing about the rest of its folder. The report itself carries no signature.' };
  }

  async function tasks() {
    if (!root) return [];
    const names = await readdir(root).catch(() => []);
    const list = [];
    for (const name of names.filter(entry => entry.endsWith('.json'))) {
      try { list.push(JSON.parse(await readFile(join(root, name), 'utf8'))); } catch { /* Skip unreadable records. */ }
    }
    return list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  const reply = (response, status, value) => response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value));
  async function handle(request, response, pathname) {
    if (!pathname.startsWith('/api/org-self-scan/')) return false;
    const host = request.headers.host;
    const post = request.method === 'POST';
    if (![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host) || request.headers['sec-fetch-site'] === 'cross-site' ||
      (request.headers.origin && request.headers.origin !== `http://${host}`) || (post && request.headers.origin !== `http://${host}`)) {
      reply(response, 403, { status: 'refused', reason: 'Same-origin Workbench request required.' });
      return true;
    }
    try {
      const route = pathname.slice('/api/org-self-scan/'.length);
      let input;
      if (post) {
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw Object.assign(new Error('Submit a JSON request from the Workbench.'), { status: 415 });
        const chunks = [];
        let size = 0;
        for await (const chunk of request) { size += chunk.length; if (size > 24 * 1024 * 1024) throw Object.assign(new Error('Request too large.'), { status: 413 }); chunks.push(chunk); }
        try { input = JSON.parse(Buffer.concat(chunks)); } catch { throw Object.assign(new Error('Expected a JSON request.'), { status: 400 }); }
      }
      if (route === 'config' && !post) {
        if (!github) return reply(response, 200, { status: 'unconfigured' }), true;
        const config = await enterpriseGithub.readConfig();
        reply(response, 200, config.status === 'ready' ? { status: 'ready', repository: config.destination.repository, baseBranch: config.destination.baseBranch,
          identity: config.identity, administrator: config.canPropose === true } : { status: config.status, reason: config.error });
      } else if (route === 'select' && post) {
        const revision = await admin({ ref: input?.ref, path: input?.path === '.' ? '' : input?.path });
        const read = await github.revisionFiles(revision.treeSha);
        reply(response, 200, { status: 'ready', repository: revision.repository, ref: revision.ref, commitSha: revision.commitSha, rootTreeSha: revision.rootTreeSha,
          treeSha: revision.treeSha, path: revision.path || '.', signedInAs: revision.identity.login, files: read.files.length, unsupported: read.problems.length +
          read.files.filter(file => file.mode === '100755').length });
      } else if (route === 'start' && post) reply(response, 200, await start({ ref: input?.ref, path: input?.path, mode: input?.mode, shell: input?.shell }));
      else if (route === 'import' && post) reply(response, 200, await importResult({ task: input?.task, folder: input?.folder, files: input?.files }));
      else if (route === 'tasks' && !post) reply(response, 200, { status: 'read', tasks: await tasks() });
      else reply(response, 404, { status: 'invalid', reason: 'Unknown self-scan request.' });
    } catch (error) {
      reply(response, error.status ?? error.enterpriseStatus ?? 502, { status: 'unavailable', reason: error.status || error.enterpriseStatus ? error.message : 'The organization repository could not be read.' });
    }
    return true;
  }
  return { handle, start, importResult, tasks };
}
