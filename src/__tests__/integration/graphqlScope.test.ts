import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { repositoryTable, tagTable } from "lib/db/schema";
import createMutationScopePlugin from "lib/graphql/plugins/mutationScope.plugin";
import createScopeEnforcementPlugin from "lib/graphql/plugins/scopeEnforcement.plugin";
import { artifactFactory } from "test/factories/artifact.factory";
import { namespaceFactory } from "test/factories/namespace.factory";
import { repositoryFactory } from "test/factories/repository.factory";
import { createTestGraphQLClient } from "test/util/graphqlClient";

import type { TokenObserver } from "lib/graphql/createGraphqlContext";

const ORG = "cccccccc-cccc-cccc-cccc-cccccccccccc";

const getTestDb = () => {
  if (!globalThis.__TEST_DATABASE__) {
    throw new Error(
      "Test database not initialized. Ensure preload.ts is configured in bunfig.toml",
    );
  }
  return globalThis.__TEST_DATABASE__;
};

/**
 * One workspace with two namespaces. The token's namespace has two private
 * repositories, the other namespace one private and one public repository.
 * Every repository has an artifact
 */
const seed = async () => {
  const { db } = getTestDb();
  const ns = await namespaceFactory.create(db, {
    name: "bound-ns",
    organizationId: ORG,
  });
  const otherNs = await namespaceFactory.create(db, {
    name: "other-ns",
    organizationId: ORG,
  });
  const repo = await repositoryFactory.create(db, {
    namespaceId: ns.id,
    name: "bound-repo",
    isPublic: false,
  });
  const sibling = await repositoryFactory.create(db, {
    namespaceId: ns.id,
    name: "sibling-repo",
    isPublic: false,
  });
  const otherPrivate = await repositoryFactory.create(db, {
    namespaceId: otherNs.id,
    name: "other-private",
    isPublic: false,
  });
  const otherPublic = await repositoryFactory.create(db, {
    namespaceId: otherNs.id,
    name: "other-public",
    isPublic: true,
  });
  const artifact = await artifactFactory.create(db, { repositoryId: repo.id });
  const siblingArtifact = await artifactFactory.create(db, {
    repositoryId: sibling.id,
  });
  const otherArtifact = await artifactFactory.create(db, {
    repositoryId: otherPrivate.id,
  });
  await artifactFactory.create(db, { repositoryId: otherPublic.id });
  return {
    ns,
    otherNs,
    repo,
    sibling,
    otherPrivate,
    otherPublic,
    artifact,
    siblingArtifact,
    otherArtifact,
  };
};

/** A token of the workspace, bound to a namespace and optionally a repository */
const token = (
  scope: "read" | "write" | "admin",
  namespaceId: string,
  repositoryId: string | null = null,
): TokenObserver => ({
  id: `token:test-${scope}`,
  name: `Test ${scope} token`,
  organizations: [ORG],
  isApiToken: true,
  tokenId: `test-token-${scope}`,
  tokenName: `test-${scope}`,
  scope,
  namespaceId,
  repositoryId,
});

/** A client with the guards the server installs */
const makeClient = (observer: TokenObserver | null) => {
  const { pool, db } = getTestDb();

  return createTestGraphQLClient({
    pool,
    db,
    observer,
    plugins: [createScopeEnforcementPlugin(), createMutationScopePlugin()],
  });
};

const makeJwtClient = () => {
  const { pool, db } = getTestDb();

  return createTestGraphQLClient({
    pool,
    db,
    observer: {
      id: "user-123",
      name: "JWT User",
      email: "jwt@example.com",
      organizations: [ORG],
    },
    plugins: [createScopeEnforcementPlugin()],
  });
};

const REPOSITORIES_QUERY = /* GraphQL */ `
  {
    repositories {
      nodes {
        name
      }
    }
  }
`;

const CREATE_REPOSITORY = /* GraphQL */ `
  mutation ($namespaceId: UUID!, $name: String!) {
    createRepository(
      input: {
        repository: { namespaceId: $namespaceId, name: $name, artifactType: "oci" }
      }
    ) {
      repository {
        rowId
      }
    }
  }
`;

const DELETE_REPOSITORY = /* GraphQL */ `
  mutation ($rowId: UUID!) {
    deleteRepository(input: { rowId: $rowId }) {
      repository {
        rowId
      }
    }
  }
`;

const CREATE_NAMESPACE = /* GraphQL */ `
  mutation ($organizationId: UUID!) {
    createNamespace(
      input: { namespace: { name: "token-made-ns", organizationId: $organizationId } }
    ) {
      namespace {
        rowId
      }
    }
  }
`;

const CREATE_TAG = /* GraphQL */ `
  mutation ($repositoryId: UUID!, $artifactId: UUID!) {
    createTag(
      input: { tag: { repositoryId: $repositoryId, artifactId: $artifactId, name: "v1" } }
    ) {
      tag {
        rowId
      }
    }
  }
`;

const forbidden = (errors: readonly { extensions?: unknown }[] | undefined) =>
  (errors ?? []).filter(
    (e) => (e.extensions as { code?: string } | undefined)?.code === "FORBIDDEN",
  );

const namesOf = (result: { data?: unknown }) =>
  (
    (result.data as { repositories: { nodes: { name: string }[] } })
      .repositories.nodes ?? []
  )
    .map((node) => node.name)
    .sort();

describe("GraphQL scope enforcement", () => {
  beforeEach(async () => {
    const { db } = getTestDb();
    await db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, api_token, namespace CASCADE`,
    );
  });

  describe("scope levels", () => {
    test("a read token can query but not write", async () => {
      const { ns } = await seed();
      const client = makeClient(token("read", ns.id));

      const read = await client.execute(REPOSITORIES_QUERY);
      expect(read.errors).toBeUndefined();

      const write = await client.execute(CREATE_REPOSITORY, {
        namespaceId: ns.id,
        name: "made-by-read",
      });
      expect(write.errors?.[0]?.message).toContain("write");
      expect(forbidden(write.errors)).toHaveLength(1);
    });

    test("a write token writes in its namespace but cannot delete", async () => {
      const { ns, repo } = await seed();
      const client = makeClient(token("write", ns.id));

      const write = await client.execute(CREATE_REPOSITORY, {
        namespaceId: ns.id,
        name: "made-by-write",
      });
      expect(write.errors).toBeUndefined();

      const del = await client.execute(DELETE_REPOSITORY, { rowId: repo.id });
      expect(del.errors?.[0]?.message).toContain("admin");
      expect(forbidden(del.errors)).toHaveLength(1);
    });

    test("an admin token deletes in its namespace", async () => {
      const { ns, repo } = await seed();
      const client = makeClient(token("admin", ns.id));

      const del = await client.execute(DELETE_REPOSITORY, { rowId: repo.id });
      expect(forbidden(del.errors)).toHaveLength(0);
      const rows = await getTestDb()
        .db.select()
        .from(repositoryTable)
        .where(eq(repositoryTable.id, repo.id));
      expect(rows).toHaveLength(0);
    });

    test("no token creates a namespace", async () => {
      const { ns } = await seed();
      const client = makeClient(token("admin", ns.id));

      const result = await client.execute(CREATE_NAMESPACE, {
        organizationId: ORG,
      });
      expect(forbidden(result.errors)).toHaveLength(1);
    });
  });

  describe("writes stay inside the token's binding", () => {
    test("a namespace token cannot write to another namespace of its workspace", async () => {
      const { ns, otherNs, otherPrivate, otherArtifact } = await seed();
      const client = makeClient(token("admin", ns.id));

      const repo = await client.execute(CREATE_REPOSITORY, {
        namespaceId: otherNs.id,
        name: "planted",
      });
      expect(forbidden(repo.errors)).toHaveLength(1);

      const tag = await client.execute(CREATE_TAG, {
        repositoryId: otherPrivate.id,
        artifactId: otherArtifact.id,
      });
      expect(forbidden(tag.errors)).toHaveLength(1);

      const del = await client.execute(DELETE_REPOSITORY, {
        rowId: otherPrivate.id,
      });
      expect(forbidden(del.errors)).toHaveLength(1);

      const tags = await getTestDb()
        .db.select()
        .from(tagTable)
        .where(eq(tagTable.repositoryId, otherPrivate.id));
      expect(tags).toHaveLength(0);
      const repos = await getTestDb()
        .db.select()
        .from(repositoryTable)
        .where(eq(repositoryTable.namespaceId, otherNs.id));
      expect(repos).toHaveLength(2);
    });

    test("a repository token cannot write to a sibling repository", async () => {
      const { ns, repo, sibling, siblingArtifact } = await seed();
      const client = makeClient(token("write", ns.id, repo.id));

      const result = await client.execute(CREATE_TAG, {
        repositoryId: sibling.id,
        artifactId: siblingArtifact.id,
      });
      expect(forbidden(result.errors)).toHaveLength(1);
      const tags = await getTestDb()
        .db.select()
        .from(tagTable)
        .where(eq(tagTable.repositoryId, sibling.id));
      expect(tags).toHaveLength(0);
    });

    test("a repository token tags in its own repository", async () => {
      const { ns, repo, artifact } = await seed();
      const client = makeClient(token("write", ns.id, repo.id));

      const result = await client.execute(CREATE_TAG, {
        repositoryId: repo.id,
        artifactId: artifact.id,
      });
      expect(result.errors).toBeUndefined();
    });

    test("a repository token cannot move its tag into a sibling repository", async () => {
      const { ns, repo, sibling, artifact } = await seed();
      const [tag] = await getTestDb()
        .db.insert(tagTable)
        .values({ repositoryId: repo.id, artifactId: artifact.id, name: "v1" })
        .returning();
      const client = makeClient(token("write", ns.id, repo.id));

      const result = await client.execute(
        /* GraphQL */ `
          mutation ($rowId: UUID!, $repositoryId: UUID!) {
            updateTag(input: { rowId: $rowId, patch: { repositoryId: $repositoryId } }) {
              tag { rowId }
            }
          }
        `,
        { rowId: tag!.id, repositoryId: sibling.id },
      );
      expect(forbidden(result.errors)).toHaveLength(1);
    });

    test("a repository token cannot create a repository", async () => {
      const { ns, repo } = await seed();
      const client = makeClient(token("admin", ns.id, repo.id));

      const result = await client.execute(CREATE_REPOSITORY, {
        namespaceId: ns.id,
        name: "made-by-repo-token",
      });
      expect(forbidden(result.errors)).toHaveLength(1);
    });
  });

  describe("reads stay inside the token's binding", () => {
    test("a namespace token sees its namespace and public repositories only", async () => {
      const { ns } = await seed();
      const result = await makeClient(token("read", ns.id)).execute(
        REPOSITORIES_QUERY,
      );

      expect(result.errors).toBeUndefined();
      expect(namesOf(result)).toEqual([
        "bound-repo",
        "other-public",
        "sibling-repo",
      ]);
    });

    test("a repository token sees its repository and public repositories only", async () => {
      const { ns, repo } = await seed();
      const result = await makeClient(token("read", ns.id, repo.id)).execute(
        REPOSITORIES_QUERY,
      );

      expect(result.errors).toBeUndefined();
      expect(namesOf(result)).toEqual(["bound-repo", "other-public"]);
    });

    test("a token cannot read another namespace's private artifacts", async () => {
      const { ns, otherArtifact, artifact } = await seed();
      const result = await makeClient(token("read", ns.id)).execute(
        /* GraphQL */ `
          {
            artifacts {
              nodes {
                rowId
              }
            }
          }
        `,
      );

      const ids = (
        result.data as { artifacts: { nodes: { rowId: string }[] } }
      ).artifacts.nodes.map((node) => node.rowId);
      expect(ids).toContain(artifact.id);
      expect(ids).not.toContain(otherArtifact.id);
    });

    test("a signed-in member sees every repository of the workspace", async () => {
      await seed();
      const result = await makeJwtClient().execute(REPOSITORIES_QUERY);

      expect(result.errors).toBeUndefined();
      expect(namesOf(result)).toEqual([
        "bound-repo",
        "other-private",
        "other-public",
        "sibling-repo",
      ]);
    });
  });

  describe("JWT user (no isApiToken)", () => {
    test("passes through mutations without scope checks", async () => {
      const { otherNs } = await seed();
      const result = await makeJwtClient().execute(CREATE_REPOSITORY, {
        namespaceId: otherNs.id,
        name: "made-by-member",
      });

      expect(forbidden(result.errors)).toHaveLength(0);
    });
  });
});
