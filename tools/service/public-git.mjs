// The public acquisition surfaces intentionally accept only these service-owned HTTPS origins.
const origins = new Set(['https://github.com', 'https://gitlab.com', 'https://bitbucket.org', 'https://codeberg.org']);

export function permittedPublicGit(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return origins.has(url.origin) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export const publicGitReason = 'Choose an HTTPS repository on GitHub, GitLab, Bitbucket or Codeberg, or open a local checkout.';
