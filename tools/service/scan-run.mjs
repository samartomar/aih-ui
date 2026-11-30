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
const gitHost = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/;

/** Turns reviewed descriptors into command arguments. Local paths are already absolute and checked. */
export function commandArguments(targets, { kinds, tools, mode, origin, internalScopes }) {
  if (!Array.isArray(targets) || !targets.length || targets.length > MAX_TARGETS) throw Error('Choose between one and ' + MAX_TARGETS + ' targets.');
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
  if (refs.size > 1) throw Error('Use one Git ref for the Git targets in a run.');
  const result = [...args];
  if (refs.size) result.push('--ref', [...refs][0]);
  if (kinds?.length) result.push('--kinds', kinds.join(','));
  if (tools?.length) result.push('--tools', tools.join(','));
  if (mode === 'ai') result.push('--mode', 'ai');
  if (origin) result.push('--origin', origin);
  for (const scope of internalScopes ?? []) result.push('--internal-scope', scope);
  return result;
}

/** Runs the published command once and returns its JSON document with the exit status. */
export function runScanCommand(targets, outDir, options) {
  const args = ['scan', ...commandArguments(targets, options), '--out', outDir, '--json'];
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scanCommand(), ...args], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' },
    });
    const out = [];
    const err = [];
    let size = 0;
    child.stdout.on('data', chunk => { size += chunk.length; if (size <= 64 * 1024 * 1024) out.push(chunk); });
    child.stderr.on('data', chunk => { if (err.length < 64) err.push(chunk); });
    child.on('error', rejectRun);
    child.on('close', status => {
      const text = Buffer.concat(out).toString('utf8');
      try { resolveRun({ exit: status, document: JSON.parse(text), notices: Buffer.concat(err).toString('utf8').trim().slice(0, 2000) }); }
      catch { resolveRun({ exit: status, document: null, notices: Buffer.concat(err).toString('utf8').trim().slice(0, 2000) }); }
    });
  });
}

export function insideFolder(root, file) {
  const name = relative(root, file);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
}

/** Reasons Scan gives for a source or item that exceeds a published input limit. */
export const resourceLimitReason = code => typeof code === 'string' &&
  /(?:^|-)(?:size|count|depth|length|limit|too-many|items|files)(?:$|-)/.test(code);
