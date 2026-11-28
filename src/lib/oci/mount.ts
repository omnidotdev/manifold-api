/**
 * @file Where a cross-repository blob mount may take its blob from.
 *
 * `POST /v2/<name>/blobs/uploads/?mount=<digest>&from=<repo>` links a blob the
 * registry already stores into `<name>` without an upload. Linking makes the
 * blob readable through `<name>`, so with registry auth on it may only come
 * from a repository the request could read itself: the named `from`, never
 * "any repository holding that digest". Otherwise a push token for one
 * repository would read any private layer whose digest it learned.
 */

import { and, eq } from "drizzle-orm";

import { dbPool } from "lib/db";
import { artifactTable, namespaceTable, repositoryTable } from "lib/db/schema";

type Artifact = typeof artifactTable.$inferSelect;

/**
 * Split a repository name into namespace and repository: `namespace/repo`
 * (the repository may itself contain slashes), or `repo` alone in `library`
 */
export const parseRepoName = (
  name: string,
): { namespace: string; repo: string } => {
  const parts = name.split("/");
  if (parts.length === 1) {
    return { namespace: "library", repo: parts[0] };
  }
  return { namespace: parts[0], repo: parts.slice(1).join("/") };
};

/** The stored copy of `digest` in `namespace/repo`, if any */
const findInRepository = async (
  db: typeof dbPool,
  namespace: string,
  repo: string,
  digest: string,
): Promise<Artifact | undefined> => {
  const [row] = await db
    .select({ artifact: artifactTable })
    .from(artifactTable)
    .innerJoin(
      repositoryTable,
      eq(artifactTable.repositoryId, repositoryTable.id),
    )
    .innerJoin(
      namespaceTable,
      eq(repositoryTable.namespaceId, namespaceTable.id),
    )
    .where(
      and(
        eq(namespaceTable.name, namespace),
        eq(repositoryTable.name, repo),
        eq(artifactTable.digest, digest),
      ),
    )
    .limit(1);
  return row?.artifact;
};

/**
 * The stored blob a mount of `digest` may link, or undefined (the caller then
 * starts a normal upload, which the distribution spec allows).
 *
 * With `requireAuth`, only the named `from` repository is a source, and only
 * when `canRead` says the request may read it. Without registry auth every
 * repository is anonymously readable, so any stored copy will do (the global
 * content-addressed dedup this registry used before)
 */
export const resolveMountSource = async (
  digest: string,
  from: string | undefined,
  {
    requireAuth,
    canRead,
    db = dbPool,
  }: {
    requireAuth: boolean;
    canRead: (namespace: string, repo: string) => Promise<boolean>;
    db?: typeof dbPool;
  },
): Promise<Artifact | undefined> => {
  let source: Artifact | undefined;
  if (from) {
    const { namespace, repo } = parseRepoName(from);
    if (!requireAuth || (await canRead(namespace, repo))) {
      source = await findInRepository(db, namespace, repo, digest);
    }
  }
  if (!source && !requireAuth) {
    const [row] = await db
      .select()
      .from(artifactTable)
      .where(eq(artifactTable.digest, digest))
      .limit(1);
    source = row;
  }
  return source?.storagePath ? source : undefined;
};
