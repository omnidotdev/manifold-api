import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";

import createMutationScopePlugin from "lib/graphql/plugins/mutationScope.plugin";
import { tagTable } from "lib/db/schema";
import { ociRouter } from "lib/oci";
import { artifactFactory } from "test/factories/artifact.factory";
import { namespaceFactory } from "test/factories/namespace.factory";
import { repositoryFactory } from "test/factories/repository.factory";
import { createTestGraphQLClient } from "test/util/graphqlClient";

import type { ContextObserver } from "lib/graphql/createGraphqlContext";

// The OCI router's pool reads the native PG* variables (see oci.test.ts)
const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json";

const getTestDb = () => globalThis.__TEST_DATABASE__;

/** A member of org B only, with the mutation guard the server installs */
const orgBClient = () => {
  const { pool, db } = getTestDb();
  const observer: ContextObserver = {
    id: "user-b",
    name: "B User",
    organizations: [ORG_B],
  };
  return createTestGraphQLClient({
    pool,
    db,
    observer,
    plugins: [createMutationScopePlugin()],
  });
};

/**
 * Org A has a private repository with an artifact. Org B has two
 * repositories, each with an artifact of its own
 */
const seed = async () => {
  const { db } = getTestDb();
  const nsA = await namespaceFactory.create(db, {
    name: "org-a-ns",
    organizationId: ORG_A,
  });
  const nsB = await namespaceFactory.create(db, {
    name: "library",
    organizationId: ORG_B,
  });
  const repoA = await repositoryFactory.create(db, {
    namespaceId: nsA.id,
    name: "a-private",
    isPublic: false,
  });
  const repoB = await repositoryFactory.create(db, {
    namespaceId: nsB.id,
    name: "b-public",
    isPublic: true,
  });
  const repoB2 = await repositoryFactory.create(db, {
    namespaceId: nsB.id,
    name: "b-other",
    isPublic: false,
  });
  const artifactA = await artifactFactory.create(db, {
    repositoryId: repoA.id,
    mediaType: MANIFEST_TYPE,
    content: JSON.stringify({ schemaVersion: 2, secret: "org-a" }),
  });
  const artifactB = await artifactFactory.create(db, {
    repositoryId: repoB.id,
  });
  const artifactB2 = await artifactFactory.create(db, {
    repositoryId: repoB2.id,
  });
  return { repoA, repoB, repoB2, artifactA, artifactB, artifactB2 };
};

const CREATE_TAG = /* GraphQL */ `
  mutation ($input: CreateTagInput!) {
    createTag(input: $input) { tag { rowId } }
  }
`;

const UPDATE_TAG = /* GraphQL */ `
  mutation ($input: UpdateTagInput!) {
    updateTag(input: $input) { tag { rowId } }
  }
`;

const tagsOf = (repositoryId: string) =>
  getTestDb().db.select().from(tagTable).where(eq(tagTable.repositoryId, repositoryId));

describe("a tag names an artifact of its own repository", () => {
  beforeEach(async () => {
    await getTestDb().db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, namespace CASCADE`,
    );
  });

  test("createTag refuses another workspace's artifact", async () => {
    const { repoB, artifactA } = await seed();

    const result = await orgBClient().execute(CREATE_TAG, {
      input: {
        tag: { repositoryId: repoB.id, artifactId: artifactA.id, name: "x" },
      },
    });

    expect(result.errors).toBeDefined();
    expect(await tagsOf(repoB.id)).toHaveLength(0);
  });

  test("createTag refuses an artifact of another repository in the same workspace", async () => {
    const { repoB, artifactB2 } = await seed();

    const result = await orgBClient().execute(CREATE_TAG, {
      input: {
        tag: { repositoryId: repoB.id, artifactId: artifactB2.id, name: "x" },
      },
    });

    expect(result.errors).toBeDefined();
    expect(await tagsOf(repoB.id)).toHaveLength(0);
  });

  test("createTag tags an artifact of the tag's own repository", async () => {
    const { repoB, artifactB } = await seed();

    const result = await orgBClient().execute(CREATE_TAG, {
      input: {
        tag: { repositoryId: repoB.id, artifactId: artifactB.id, name: "v1" },
      },
    });

    expect(result.errors).toBeUndefined();
    expect(await tagsOf(repoB.id)).toHaveLength(1);
  });

  test("updateTag refuses repointing a tag at another workspace's artifact", async () => {
    const { repoB, artifactA, artifactB } = await seed();
    const [tag] = await getTestDb()
      .db.insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactB.id, name: "v1" })
      .returning();

    const result = await orgBClient().execute(UPDATE_TAG, {
      input: { rowId: tag!.id, patch: { artifactId: artifactA.id } },
    });

    expect(result.errors).toBeDefined();
    const [row] = await tagsOf(repoB.id);
    expect(row?.artifactId).toBe(artifactB.id);
  });

  test("updateTag refuses moving a tag to a repository its artifact is not in", async () => {
    const { repoB, repoB2, artifactB } = await seed();
    const [tag] = await getTestDb()
      .db.insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactB.id, name: "v1" })
      .returning();

    const result = await orgBClient().execute(UPDATE_TAG, {
      input: { rowId: tag!.id, patch: { repositoryId: repoB2.id } },
    });

    expect(result.errors).toBeDefined();
    expect(await tagsOf(repoB.id)).toHaveLength(1);
  });

  test("updateTag still renames a tag", async () => {
    const { repoB, artifactB } = await seed();
    const [tag] = await getTestDb()
      .db.insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactB.id, name: "v1" })
      .returning();

    const result = await orgBClient().execute(UPDATE_TAG, {
      input: { rowId: tag!.id, patch: { name: "v2" } },
    });

    expect(result.errors).toBeUndefined();
    const [row] = await tagsOf(repoB.id);
    expect(row?.name).toBe("v2");
  });
});

describe("an artifact's repository, digest and storage are fixed", () => {
  beforeEach(async () => {
    await getTestDb().db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, namespace CASCADE`,
    );
  });

  test("createArtifact takes no storage path", async () => {
    const { repoB } = await seed();

    const result = await orgBClient().execute(
      /* GraphQL */ `
        mutation ($input: CreateArtifactInput!) {
          createArtifact(input: $input) { artifact { rowId } }
        }
      `,
      {
        input: {
          artifact: {
            repositoryId: repoB.id,
            digest: `sha256:${"0".repeat(64)}`,
            size: "1",
            mediaType: "application/octet-stream",
            storagePath: "sha256/00",
          },
        },
      },
    );

    expect(result.errors?.[0]?.message).toContain("storagePath");
  });

  for (const field of ["repositoryId", "digest", "storagePath"]) {
    test(`updateArtifact takes no ${field}`, async () => {
      const { repoB2, artifactB } = await seed();
      const value = field === "repositoryId" ? repoB2.id : "sha256:other";

      const result = await orgBClient().execute(
        /* GraphQL */ `
          mutation ($input: UpdateArtifactInput!) {
            updateArtifact(input: $input) { artifact { rowId } }
          }
        `,
        { input: { rowId: artifactB.id, patch: { [field]: value } } },
      );

      expect(result.errors?.[0]?.message).toContain(field);
    });
  }
});

describe("registry reads resolve a tag inside its own repository", () => {
  beforeEach(async () => {
    await getTestDb().db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, namespace CASCADE`,
    );
  });

  test("a tag pointing at another repository's artifact serves nothing", async () => {
    const { repoB, artifactA } = await seed();
    // a row written before the mutation check existed
    await getTestDb()
      .db.insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactA.id, name: "x" });
    const app = new Elysia().use(ociRouter);

    for (const method of ["GET", "HEAD"]) {
      const res = await app.handle(
        new Request(`http://test/v2/${repoB.name}/manifests/x`, {
          method,
          headers: { Accept: MANIFEST_TYPE },
        }),
      );

      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("org-a");
    }
  });
});
