// Core never infers a repository. An administrator declares the project's repository for this host.
const name = /^[a-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const repositoryIs = value => typeof value === 'string' && value.length <= 300 && name.test(value) && !value.includes('..');

export function projectRepository(env = process.env) {
  const value = env.AIH_WORKBENCH_PROJECT_REPOSITORY;
  if (!value) return undefined;
  if (!repositoryIs(value)) throw Error('AIH_WORKBENCH_PROJECT_REPOSITORY must name a repository such as github.com/owner/name.');
  return value;
}
