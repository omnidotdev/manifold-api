import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { apiTokenTable } from "lib/db/schema";
import { authorizeOci } from "lib/oci/auth";
import { withScanToken } from "lib/scan/token";
import { namespaceFactory, repositoryFactory } from "test/factories";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

/** How Trivy (docker Basic auth) presents the credentials */
const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

describe("scan tokens", () => {
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE api_token, repository, namespace CASCADE`,
    );
  });

  test("a scan pulls with a read token of the image's namespace, revoked after", async () => {
    const ns = await namespaceFactory.create(getDb(), {
      name: "fractal-matterforge",
    });
    await repositoryFactory.create(getDb(), {
      namespaceId: ns.id,
      name: "website",
      isPublic: false,
      artifactType: "container",
    });

    let header = "";
    const during = await withScanToken(
      ns.id,
      async (credentials) => {
        expect(credentials).toBeDefined();
        header = basic(credentials!.username, credentials!.password);
        return {
          read: (
            await authorizeOci("fractal-matterforge", "website", "read", header)
          ).ok,
          write: (
            await authorizeOci("fractal-matterforge", "website", "write", header)
          ).ok,
          elsewhere: (await authorizeOci("omni", "website", "read", header)).ok,
        };
      },
      { requireAuth: true, db: getDb() },
    );

    expect(during).toEqual({ read: true, write: false, elsewhere: false });
    expect(
      (await authorizeOci("fractal-matterforge", "website", "read", header)).ok,
    ).toBe(false);
  });

  test("the token is revoked when the scan throws", async () => {
    const ns = await namespaceFactory.create(getDb(), { name: "omni" });

    await expect(
      withScanToken(
        ns.id,
        async () => {
          throw new Error("trivy exited 1");
        },
        { requireAuth: true, db: getDb() },
      ),
    ).rejects.toThrow("trivy exited 1");

    const tokens = await getDb().select().from(apiTokenTable);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.isActive).toBe(false);
  });

  test("without registry auth, nothing is minted", async () => {
    const ns = await namespaceFactory.create(getDb(), { name: "omni" });
    const credentials = await withScanToken(ns.id, async (c) => c, {
      requireAuth: false,
      db: getDb(),
    });
    expect(credentials).toBeUndefined();
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
  });
});
