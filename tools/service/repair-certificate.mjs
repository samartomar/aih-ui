import { X509Certificate } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const certificateLimit = 64 * 1024;

export function readPublicCaPem(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > certificateLimit) return null;
  const pem = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const certificates = text.match(pem);
  if (!certificates?.length || text.replace(pem, '').trim()) return null;
  try {
    const parsed = certificates.map(bytes => new X509Certificate(bytes));
    return parsed.every(certificate => certificate.ca) ? parsed.map(certificate => certificate.toString()).join('') : null;
  } catch { return null; }
}

export async function withRepairCertificate(text, prepare) {
  const directory = await mkdtemp(join(tmpdir(), 'aih-repair-preview-'));
  const file = join(directory, 'certificate.pem');
  try {
    await writeFile(file, text, { mode: 0o600, flag: 'wx' });
    return await prepare({ os: false, supplied: [{ id: 'workbench-certificate', file }] });
  } finally {
    try { await unlink(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    finally { await rmdir(directory); }
  }
}
