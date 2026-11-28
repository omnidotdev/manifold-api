import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { authenticateRegistryToken } from "lib/auth/registryToken";
import { generateApiToken } from "lib/auth/token";
import { authenticateCargoToken } from "lib/cargo/auth";
import { apiTokenTable } from "lib/db/schema";
import { authenticateNpmToken } from "lib/npm/auth";
import { namespaceFactory } from "test/factories";
import { makeYogaServer } from "test/util/server";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";

/** A write token on a platform-owned namespace, created by `createdBy` */
const tokenFor = async (createdBy: string) => {
  const ns = await namespaceFactory.create(getDb(), {
    name: `ns-${Math.random().toString(36).slice(2, 8)}`,
    organizationId: PLATFORM_ORG,
  });
  const generated = generateApiToken();
  await getDb().insert(apiTokenTable).values({
    name: "t",
    tokenHash: generated.hash,
    tokenPrefix: generated.prefix,
    namespaceId: ns.id,
    scope: "write",
    createdBy,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return generated.plaintext;
};

const query = (token: string) =>
  makeYogaServer({ headers: { authorization: `Bearer ${token}` } }).fetch(
    "http://test/graphql",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ namespaces { nodes { rowId } } }" }),
    },
  );

describe("platform-minted tokens on GraphQL", () => {
  beforeEach(async () => {
    await getDb().execute(sql`TRUNCATE TABLE api_token, namespace CASCADE`);
  });

  test("a broker or scan token is refused, so it never acts for the platform org", async () => {
    for (const createdBy of [
      "broker:system:serviceaccount:fractal-system:fractal-operator",
      "system:scanner",
    ]) {
      const response = await query(await tokenFor(createdBy));
      expect(response.status).toBe(401);
    }
  });

  test("a token a user created still works", async () => {
    const response = await query(await tokenFor("user-1"));
    const json = (await response.json()) as { errors?: unknown };
    expect(json.errors).toBeUndefined();
  });
});

describe("platform-minted tokens on the package registries and webhooks", () => {
  beforeEach(async () => {
    await getDb().execute(sql`TRUNCATE TABLE api_token, namespace CASCADE`);
  });

  test("npm, cargo, and the registry-token routes refuse them and accept user tokens", async () => {
    const platform = await tokenFor(
      "broker:system:serviceaccount:fractal-system:fractal-operator",
    );
    const user = await tokenFor("user-1");
    // cargo sends the bare token, the others a Bearer header
    const header = (token: string, bare: boolean) =>
      bare ? token : `Bearer ${token}`;
    for (const [authenticate, bare] of [
      [authenticateRegistryToken, false],
      [authenticateNpmToken, false],
      [authenticateCargoToken, true],
    ] as const) {
      expect(await authenticate(header(platform, bare))).toBeNull();
      expect(await authenticate(header(user, bare))).not.toBeNull();
    }
  });
});
