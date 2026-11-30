import { resolve } from 'node:path';

const locks = new Map();

/** One operation lock for each project folder in this process, shared by every adapter that can change that folder. */
export function projectLock(project) {
  const path = typeof project === 'string' ? resolve(project) : '';
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  if (!locks.has(key)) locks.set(key, { busy: false });
  return locks.get(key);
}

export const replacedInputs = () => ({ status: 'unavailable', code: 'REVIEW_STALE',
  reason: 'The Catalog inputs of this host changed during the review. Prepare again.' });
