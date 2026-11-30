import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

const limit = 256 * 1024;

/**
 * The trust root the operator set in place of the one Scan ships, or undefined when the setting is absent. A setting that is present
 * but unusable hands Scan no trust material, which Scan refuses: it never falls back to the shipped root. Only the host's own
 * environment sets it. The digest names the exact bytes, so a recorded verdict can be read against the root that produced it.
 */
export async function readTrustRoot({ path, read }) {
  if (path === undefined) return undefined;
  const unusable = problem => ({ trustedRoot: null, note: { source: 'configured', problem } });
  if (!isAbsolute(path)) return unusable('the configured trust root is not an absolute path');
  try {
    const trustedRoot = await read(path, limit);
    return { trustedRoot, note: { source: 'configured', sha256: createHash('sha256').update(trustedRoot).digest('hex') } };
  } catch { return unusable('the configured trust root file could not be read, or is too large'); }
}

const rejected = result => result.status !== 'ok' && ['trusted-root', 'trust-data-unavailable'].includes(result.reason);

/** Checks a summary against the operator's root only. `note` says which root, and why when nothing could be checked with it. */
export async function verifyWithRoot(scan, root, { bytes, signature, signers, options }) {
  // A Scan that does not refuse absent trust material would also ignore the operator's root and use its own.
  const probe = await scan.verifySummary(bytes, signature, signers, { trustedRoot: null });
  if (probe.status === 'ok') {
    return { result: { status: 'refused', reason: 'trust-data-unavailable' },
      note: { ...root.note, problem: 'this Scan package does not check against a configured trust root' } };
  }
  const result = await scan.verifySummary(bytes, signature, signers, { ...options, trustedRoot: root.trustedRoot });
  return { result, note: rejected(result) && !root.note.problem
    ? { ...root.note, problem: 'Scan refused the configured trust root (' + result.status + ' · ' + result.reason + ')' } : root.note };
}
