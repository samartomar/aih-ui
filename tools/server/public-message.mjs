// A message this host wrote for a person is kept. A system error, or any text that names a local path, is not.
const systemCode = /^E[A-Z0-9_]{2,}$/;
const localPath = /(?:^|[\s'"`(=:,[])(?:[a-z]:[\\/]|\\\\|\/(?!\/)[\w.~-]+\/|file:\/\/)/i;

export function publicMessage(error, fallback) {
  const message = error?.message;
  if (typeof message !== 'string' || !message || message.length > 600) return fallback;
  return systemCode.test(error.code ?? '') || localPath.test(message) ? fallback : message;
}
