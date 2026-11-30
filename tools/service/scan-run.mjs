import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { permittedPublicGit, publicGitReason } from './public-git.mjs';

/**
 * Several-target Scan runs. The installed package publishes the `aih-scan` command for scanning
 * several targets into one new output folder; this module runs that command (never through a
 * shell, never from scanned content) and reads its JSON answer.
 */
const require = createRequire(import.meta.url);

export function scanCommand() {
  const manifestPath = require.resolve('@aihq/scan/package.json');
  const manifest = require(manifestPath);
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.['aih-scan'];
  if (typeof bin !== 'string') throw new Error('The installed Scan package publishes no command.');
  return join(dirname(manifestPath), bin);
}

const MAX_TARGETS = 16;
/** A run that never ends would hold the host's scan slot for good. */
export const SCAN_LIMIT_MS = 30 * 60 * 1000;

/** A value the command would read as an option. */
export const optionLike = value => typeof value === 'string' && value.startsWith('-');

/**
 * The command takes one `--ref` for the whole run and applies it to every target (it refuses it for a target that is not Git).
 * A Git target that names no ref would be scanned at another target's ref, so the refs of one run must agree.
 */
export function checkRefs(targets) {
  const refs = new Set(targets.filter(target => target.type === 'git').map(target => target.ref ?? ''));
  if (refs.size > 1) throw Error('Scan takes one Git ref for a run. Scan targets with different refs, or with and without a ref, in separate runs.');
  if ([...refs][0] && targets.some(target => target.type !== 'git')) throw Error('A Git ref applies only to Git targets. Scan the other targets in a separate run.');
  if ([...refs].some(optionLike)) throw Error('A Git ref cannot begin with a dash.');
}

/** Turns reviewed descriptors into command arguments. Local paths are already absolute and checked. */
export function commandArguments(targets, { kinds, tools, mode, origin, internalScopes }) {
  if (!Array.isArray(targets) || !targets.length || targets.length > MAX_TARGETS) throw Error('Choose between one and ' + MAX_TARGETS + ' targets.');
  checkRefs(targets);
  if ([...(kinds ?? []), ...(tools ?? [])].some(optionLike)) throw Error('A kind or tool name cannot begin with a dash.');
  const args = [];
  const refs = new Set();
  for (const target of targets) {
    switch (target.type) {
      case 'folder':
        args.push(target.path);
        break;
      case 'npm-file':
        args.push('npm-file:' + target.path);
        break;
      case 'npm':
        if (optionLike(target.package)) throw Error('A package name cannot begin with a dash.');
        args.push('npm:' + target.package + '@' + target.version);
        break;
      case 'remote':
        args.push('mcp-url:' + target.url);
        break;
      case 'git': {
        if (!permittedPublicGit(target.repo)) throw Error(publicGitReason);
        if (target.ref) refs.add(target.ref);
        args.push(target.repo);
        break;
      }
      default:
        throw Error('Choose a supported Scan target.');
    }
  }
  const result = [...args];
  if (refs.size) result.push('--ref', [...refs][0]);
  if (kinds?.length) result.push('--kinds', kinds.join(','));
  if (tools?.length) result.push('--tools', tools.join(','));
  if (mode === 'ai') result.push('--mode', 'ai');
  if (origin) result.push('--origin', origin);
  for (const scope of internalScopes ?? []) result.push('--internal-scope', scope);
  return result;
}

/** Runs the published command once and returns its JSON document with the exit status. It is stopped after SCAN_LIMIT_MS. */
export function runScanCommand(targets, outDir, options) {
  const args = ['scan', ...commandArguments(targets, options), '--out', outDir, '--json'];
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scanCommand(), ...args], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' },
    });
    const out = [];
    const err = [];
    let size = 0, timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, options?.limitMs ?? SCAN_LIMIT_MS);
    child.stdout.on('data', chunk => { size += chunk.length; if (size <= 64 * 1024 * 1024) out.push(chunk); });
    child.stderr.on('data', chunk => { if (err.length < 64) err.push(chunk); });
    child.on('error', error => { clearTimeout(timer); rejectRun(error); });
    child.on('close', status => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8');
      const notices = timedOut ? 'Scan did not finish in time and was stopped.' : Buffer.concat(err).toString('utf8').trim().slice(0, 2000);
      try { resolveRun({ exit: status, document: timedOut ? null : JSON.parse(text), notices }); }
      catch { resolveRun({ exit: status, document: null, notices }); }
    });
  });
}

export function insideFolder(root, file) {
  const name = relative(root, file);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
}

/** The refusal codes Scan publishes for input beyond one of its limits (`aih-scan-limits/1`). Other refusals are not limits. */
const LIMIT_REASONS = new Set(['source-size', 'file-size', 'files', 'depth', 'path-length', 'bytes', 'limit']);
export const resourceLimitReason = code => typeof code === 'string' && LIMIT_REASONS.has(code);
