import { isAbsolute } from 'node:path';
import { matchSummaries, selfScanMatch } from './self-scan-match.mjs';

const KEY = /(git-sha(?:1:[a-f0-9]{40}|256:[a-f0-9]{64}))/;
const MODES = new Set(['100644', '100755']);

/** The first scan key a reference names, if any. */
export const referencedKey = text => (typeof text === 'string' ? KEY.exec(text)?.[1] : undefined);

/** A retained run's name is the last part of its folder, whatever separator the host uses. */
export const runNameOf = outDir => String(outDir).split(/[\\/]/).filter(Boolean).at(-1);

/** A summary covers a source only when it lists every one of the source's files, at one folder, with the same bytes and mode. */
const covers = row => row.matched === true && row.exactFolder === true && Number.isInteger(row.files) && row.files === row.repoFiles;

/** The rows of one retained run that cover exactly this source. A run is an unsigned local result, so it never authenticates anything. */
export function retainedAssociations(matches, outDir) {
  return (matches ?? []).filter(covers)
    .map(row => ({ ...row, coversSource: true, origin: 'retained', run: runNameOf(outDir), signature: 'unsigned local run', authenticated: false }));
}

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
    // A source is covered only when the summary lists exactly the source's own files, at its top folder.
    associations.push(...retainedAssociations(answer?.matches, outDir));
  }
  let referenced;
  const key = referencedKey(reference);
  if (key) {
    const { approvedEvidence } = await import('./approved-source.mjs');
    const evidence = await approvedEvidence({ itemId: 'reference', scanKey: key });
    const retained = associations.find(row => row.scanKey === key);
    if (retained) referenced = { ...retained, found: true, authenticated: false };
    else if (evidence.status !== 'read') referenced = { scanKey: key, found: false, reason: evidence.reason ?? 'No saved assessment for this key.' };
    else {
      const [row] = matchSummaries([evidence.assessment.summary], repo);
      const verification = evidence.verification;
      const root = verification?.trust?.root;
      const signature = verification?.verified === true ? (verification.withdrawn ? 'valid · withdrawn by the publisher' : verification.signer?.trusted === true ? 'valid · trusted signer' : 'valid · signer not trusted') + (root ? ', under the trust root configured for this Workbench' : '')
        : 'not verified' + (verification?.reason ? ' · ' + verification.reason : '');
      const exact = covers(row);
      referenced = { ...row, matched: exact, coversSource: exact, ...(row.matched && !exact ? { reason: 'It covers the folder "' + row.folder + '", not this whole source.' } : {}), found: true, origin: 'published', signature, summarySha256: evidence.sha256, scannedAt: evidence.assessment.summary.scannedAt,
        authenticated: exact && verification?.verified === true && !verification.withdrawn && verification.signer?.trusted === true && !root };
      if (exact) associations.push(referenced);
    }
  }
  return { status: 'read', associations, reference: referenced ?? (reference ? { found: false, reason: 'The reference names no Scan key, so nothing authenticates it.' } : undefined) };
}
