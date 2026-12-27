import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { indexLookup } from "lib/cargo/index";
import { cratePrefix } from "lib/cargo/prefix";
import { cargoMetadataTable, tagTable } from "lib/db/schema";
import createMutationScopePlugin from "lib/graphql/plugins/mutationScope.plugin";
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

  test("two aliased updateTag fields cannot leave a tag on another repository's artifact", async () => {
    const { repoB, repoB2, artifactB, artifactB2 } = await seed();
    const [tag] = await getTestDb()
      .db.insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactB.id, name: "v1" })
      .returning();

    // each field alone is consistent against the state before the request
    const result = await orgBClient().execute(
      /* GraphQL */ `
        mutation ($id: UUID!, $a2: UUID!, $r2: UUID!, $r1: UUID!) {
          first: updateTag(input: { rowId: $id, patch: { artifactId: $a2, repositoryId: $r2 } }) { tag { rowId } }
          second: updateTag(input: { rowId: $id, patch: { repositoryId: $r1 } }) { tag { rowId } }
        }
      `,
      { id: tag!.id, a2: artifactB2.id, r2: repoB2.id, r1: repoB.id },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(tagTable)
      .where(eq(tagTable.id, tag!.id));
    expect(row?.repositoryId === repoB.id && row?.artifactId === artifactB2.id).toBe(false);
  });

  test("the database refuses a tag on another repository's artifact", async () => {
    const { repoB, artifactB2 } = await seed();

    const insert = async () => {
      await getTestDb().db.insert(tagTable).values({
        repositoryId: repoB.id,
        artifactId: artifactB2.id,
        name: "x",
      });
    };
    const error = (await insert().catch((err: unknown) => err)) as {
      cause?: { constraint?: string };
    };
    expect(error?.cause?.constraint).toBe("tag_artifact_in_repository_fk");
    expect(await tagsOf(repoB.id)).toHaveLength(0);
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

describe("an artifact's storage and timestamps are set by the server", () => {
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

  test("artifacts have no update mutation", async () => {
    await seed();

    const result = await orgBClient().execute(/* GraphQL */ `
      {
        __type(name: "Mutation") {
          fields {
            name
          }
        }
      }
    `);

    const names = (
      result.data as { __type: { fields: { name: string }[] } }
    ).__type.fields.map((field) => field.name);
    expect(names).toContain("createArtifact");
    expect(names.filter((name) => name.startsWith("updateArtifact"))).toEqual(
      [],
    );
  });

  test("createdAt is not an input", async () => {
    const { repoB, artifactB } = await seed();

    const result = await orgBClient().execute(CREATE_TAG, {
      input: {
        tag: {
          repositoryId: repoB.id,
          artifactId: artifactB.id,
          name: "v1",
          createdAt: "2000-01-01T00:00:00Z",
        },
      },
    });

    expect(result.errors?.[0]?.message).toContain("createdAt");
  });

  test("a create takes no client-chosen rowId", async () => {
    const { repoB, artifactB } = await seed();

    const result = await orgBClient().execute(CREATE_TAG, {
      input: {
        tag: {
          rowId: "00000000-0000-0000-0000-0000000000aa",
          repositoryId: repoB.id,
          artifactId: artifactB.id,
          name: "v1",
        },
      },
    });

    expect(result.errors?.[0]?.message).toContain("rowId");
  });

  test("a repository's download count is not an input", async () => {
    const { repoB } = await seed();

    const result = await orgBClient().execute(
      /* GraphQL */ `
        mutation ($input: UpdateRepositoryInput!) {
          updateRepository(input: $input) { repository { rowId } }
        }
      `,
      { input: { rowId: repoB.id, patch: { downloadCount: "0" } } },
    );

    expect(result.errors?.[0]?.message).toContain("downloadCount");
  });
});

/**
 * Rows written before the foreign key existed can still point a tag at
 * another repository's artifact, so the reads are checked with the key
 * dropped and the crossed rows planted directly
 */
describe("registry reads resolve a tag inside its own repository", () => {
  beforeAll(async () => {
    await getTestDb().db.execute(
      sql`ALTER TABLE tag DROP CONSTRAINT tag_artifact_in_repository_fk`,
    );
  });

  beforeEach(async () => {
    await getTestDb().db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, namespace CASCADE`,
    );
  });

  afterAll(async () => {
    const { db } = getTestDb();
    await db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, namespace CASCADE`,
    );
    await db.execute(
      sql`ALTER TABLE tag ADD CONSTRAINT tag_artifact_in_repository_fk FOREIGN KEY (artifact_id, repository_id) REFERENCES artifact (id, repository_id) ON DELETE CASCADE`,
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

  test("the cargo index lists no crate of another repository through a crossed tag", async () => {
    const { db } = getTestDb();
    const { repoB, artifactA, artifactB } = await seed();
    await db.insert(cargoMetadataTable).values({
      artifactId: artifactB.id,
      name: repoB.name,
      vers: "1.0.0",
      cksum: "cafef00d",
      deps: [],
    });
    await db
      .insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactB.id, name: "1.0.0" });
    await db.insert(cargoMetadataTable).values({
      artifactId: artifactA.id,
      name: "secretcrate",
      vers: "9.9.9",
      cksum: "deadbeef",
      deps: [{ name: "org-a-internal-dep", req: "^1" }],
    });
    await db
      .insert(tagTable)
      .values({ repositoryId: repoB.id, artifactId: artifactA.id, name: "9.9.9" });

    const set: { status?: number } = {};
    const res = await indexLookup(
      "library",
      cratePrefix(repoB.name),
      repoB.name,
      set,
    );
    const body = res instanceof Response ? await res.text() : String(res);

    expect(set.status).toBeUndefined();
    expect(body).toContain('"vers":"1.0.0"');
    expect(body).not.toContain("secretcrate");
    expect(body).not.toContain("9.9.9");
  });
});
