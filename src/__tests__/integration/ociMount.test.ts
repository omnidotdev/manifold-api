import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { generateApiToken } from "lib/auth/token";
import { apiTokenTable, artifactTable } from "lib/db/schema";
import { ociRouter } from "lib/oci";
import { authorizeOci } from "lib/oci/auth";
import { resolveMountSource } from "lib/oci/mount";
import {
  artifactFactory,
  namespaceFactory,
  repositoryFactory,
} from "test/factories";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const DIGEST = `sha256:${"a".repeat(64)}`;

/** A private repository holding one stored blob, and a second namespace */
const seed = async () => {
  const db = getDb();
  const owner = await namespaceFactory.create(db, { name: "fractal-core" });
  const secret = await repositoryFactory.create(db, {
    namespaceId: owner.id,
    name: "website",
    isPublic: false,
    artifactType: "container",
  });
  await artifactFactory.create(db, {
    repositoryId: secret.id,
    digest: DIGEST,
    size: 3,
    mediaType: "application/octet-stream",
    content: null,
    storagePath: "blobs/a",
  });
  const other = await namespaceFactory.create(db, {
    name: "fractal-matterforge",
  });
  const otherRepo = await repositoryFactory.create(db, {
    namespaceId: other.id,
    name: "website",
    isPublic: false,
    artifactType: "container",
  });
  return { owner, other, otherRepo };
};

describe("cross-repository blob mounts", () => {
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE api_token, upload_session, artifact, tag, repository, namespace CASCADE`,
    );
  });

  test("with auth on, a digest alone mounts nothing", async () => {
    await seed();
    const refuse = async () => false;

    expect(
      await resolveMountSource(DIGEST, undefined, {
        requireAuth: true,
        canRead: refuse,
      }),
    ).toBeUndefined();
    expect(
      await resolveMountSource(DIGEST, "fractal-core/website", {
        requireAuth: true,
        canRead: refuse,
      }),
    ).toBeUndefined();
    // naming a repository that does not hold the digest finds nothing either
    expect(
      await resolveMountSource(DIGEST, "fractal-matterforge/website", {
        requireAuth: true,
        canRead: async () => true,
      }),
    ).toBeUndefined();
  });

  test("with auth on, a readable from repository is a source", async () => {
    await seed();
    const source = await resolveMountSource(DIGEST, "fractal-core/website", {
      requireAuth: true,
      canRead: async (ns, repo) =>
        ns === "fractal-core" && repo === "website",
    });
    expect(source?.digest).toBe(DIGEST);
  });

  test("a push token for another project cannot read the source", async () => {
    const { other, otherRepo } = await seed();
    const generated = generateApiToken();
    await getDb().insert(apiTokenTable).values({
      name: "push",
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      namespaceId: other.id,
      repositoryId: otherRepo.id,
      scope: "write",
      createdBy: "broker:test",
    });
    const auth = `Bearer ${generated.plaintext}`;

    const source = await resolveMountSource(DIGEST, "fractal-core/website", {
      requireAuth: true,
      canRead: async (ns, repo) =>
        (await authorizeOci(ns, repo, "read", auth)).ok,
    });
    expect(source).toBeUndefined();
  });

  test("without auth, any stored copy may be mounted (global dedup)", async () => {
    await seed();
    const source = await resolveMountSource(DIGEST, undefined, {
      requireAuth: false,
      canRead: async () => false,
    });
    expect(source?.digest).toBe(DIGEST);
  });

  test("the registry still mounts from a named repository with auth off", async () => {
    await seed();
    const app = new Elysia().use(ociRouter);
    const response = await app.handle(
      new Request(
        `http://test/v2/fractal-matterforge/website/blobs/uploads/?mount=${DIGEST}&from=fractal-core/website`,
        { method: "POST" },
      ),
    );
    expect(response.status).toBe(201);

    const linked = await getDb()
      .select({ id: artifactTable.id })
      .from(artifactTable)
      .where(and(eq(artifactTable.digest, DIGEST)));
    expect(linked).toHaveLength(2);
  });
});
