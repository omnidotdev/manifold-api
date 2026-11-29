/**
 * @file The names the registry token broker accepts: namespaces, repositories
 * inside them, and `<namespace>/<repository>` paths.
 */

/** A namespace name: a lowercase DNS label */
const NAMESPACE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** One OCI repository path component */
const PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";

/** An OCI repository name inside a namespace, per the distribution spec */
const REPOSITORY = new RegExp(`^${PATH_COMPONENT}(?:/${PATH_COMPONENT})*$`);

/** Longest repository name accepted (the spec's practical limit) */
const MAX_REPOSITORY_LENGTH = 255;

/** Whether `name` is a valid namespace name */
export const isNamespaceName = (name: string): boolean => NAMESPACE.test(name);

/** Whether `name` is a valid repository name inside a namespace */
export const isRepositoryName = (name: string): boolean =>
  name.length <= MAX_REPOSITORY_LENGTH && REPOSITORY.test(name);

/**
 * Split a `<namespace>/<repository>` path (e.g. `omni/heartbeat-api`), or
 * null when either half is not a valid name
 */
export const parseRepositoryPath = (
  path: string,
): { namespace: string; repository: string } | null => {
  const slash = path.indexOf("/");
  if (slash === -1) return null;
  const namespace = path.slice(0, slash);
  const repository = path.slice(slash + 1);
  return isNamespaceName(namespace) && isRepositoryName(repository)
    ? { namespace, repository }
    : null;
};
