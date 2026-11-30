import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

const signerFields = ['identity', 'issuer', 'subject'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * The list of trusted signers a check uses, and where it came from. Scan's own default list applies unless the operator names an
 * absolute path to a JSON array, which then replaces it. An unreadable list trusts nobody. The digest names the exact list, so a
 * recorded verdict can be read against the list that produced it.
 */
export async function readSignerList({ path, read, defaults }) {
  if (!isAbsolute(path ?? '')) {
    const list = await defaults();
    return { source: 'default', listSha256: hash(Buffer.from(JSON.stringify(list))), signerCount: list.length };
  }
  let bytes;
  try {
    bytes = await read(path, 256 * 1024);
    const list = JSON.parse(bytes);
    if (!Array.isArray(list) || list.length > 50 || list.some(entry => !entry || signerFields.some(name => typeof entry[name] !== 'string' || !entry[name] || entry[name].length > 512) ||
      (entry.extensions != null && (typeof entry.extensions !== 'object' || Object.values(entry.extensions).some(value => typeof value !== 'string'))))) throw new Error('shape');
    return { source: 'configured', listSha256: hash(bytes), signerCount: list.length,
      signers: list.map(({ identity, issuer, subject, extensions }) => ({ identity, issuer, subject, ...(extensions ? { extensions } : {}) })) };
  } catch { return { source: 'configured', ...(bytes ? { listSha256: hash(bytes) } : {}), signerCount: 0, signers: [], problem: 'The configured signer list could not be read, so no signer is trusted.' }; }
}
