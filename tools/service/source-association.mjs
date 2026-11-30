import { isAbsolute } from 'node:path';
import { matchSummaries, selfScanMatch } from './self-scan-match.mjs';

const KEY = /(git-sha(?:1:[a-f0-9]{40}|256:[a-f0-9]{64}))/;
const MODES = new Set(['100644', '100755']);

/** The first scan key a reference names, if any. */
export const referencedKey = text => (typeof text === 'string' ? KEY.exec(text)?.[1] : undefined);

/**
 * Finds the retained Scan results whose listed files are the candidate's own material (same paths,
 * SHA-256 and modes), and checks a referenced published assessment the same way, including its signature.
 */
export async function sourceAssociation({ files, outDirs, reference }) {
  if (!Array.isArray(files) || !files.length || files.length > 5000 || files.some(file => typeof file?.path !== 'string' || !MODES.has(file.mode) || !/^[a-f0-9]{64}$/.test(file.sha256 ?? ''))) {
    return { status: 'invalid', reason: 'The source material was not supplied.' };
  }
  const repo = files.map(({ path, mode, sha256 }) => ({ path, mode, sha256 }));
  const associations = [];
  for (const outDir of (Array.isArray(outDirs) ? outDirs : []).filter(path => isAbsolute(path ?? ''))) {
    const answer = await selfScanMatch({ outDir, repo }).catch(() => null);
    for (const row of answer?.matches ?? []) if (row.matched) associations.push({ ...row, origin: 'retained', run: outDir.split(/[\/]/).at(-1), signature: 'unsigned local run' });
  }
  let referenced;
  const key = referencedKey(reference);
  if (key) {
    const { approvedEvidence } = await import('./approved-source.mjs');
    const evidence = await approvedEvidence({ itemId: 'reference', scanKey: key });
    const retained = associations.find(row => row.scanKey === key);
    if (retained) referenced = { ...retained, found: true };
    else if (evidence.status !== 'read') referenced = { scanKey: key, found: false, reason: evidence.reason ?? 'No saved assessment for this key.' };
    else {
      const [row] = matchSummaries([evidence.assessment.summary], repo);
      const verification = evidence.verification;
      const signature = verification?.verified === true ? (verification.withdrawn ? 'valid · withdrawn by the publisher' : verification.signer?.trusted === true ? 'valid · trusted signer' : 'valid · signer not trusted')
        : 'not verified' + (verification?.reason ? ' · ' + verification.reason : '');
      referenced = { ...row, found: true, origin: 'published', signature, summarySha256: evidence.sha256, scannedAt: evidence.assessment.summary.scannedAt };
      if (row.matched) associations.push(referenced);
    }
  }
  return { status: 'read', associations, reference: referenced ?? (reference ? { found: false, reason: 'The reference names no Scan key, so nothing authenticates it.' } : undefined) };
}
