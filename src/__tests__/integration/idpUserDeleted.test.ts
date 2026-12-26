import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { generateApiToken } from "lib/auth/token";
import { apiTokenTable } from "lib/db/schema";
import { createIdpWebhook } from "lib/idp/webhooks";
import { globalRateLimit } from "lib/middleware/clientKey";
import { namespaceFactory } from "test/factories";

/**
 * A deleted Omni account loses every token it minted, in every workspace, and
 * nothing else changes: namespaces and other members' tokens stay. Mounted the
 * way the server mounts it, behind the global rate limiter
 */

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const SECRET = "test-idp-user-secret";
const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DELETED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const makeApp = (dropped: string[] = []) =>
  new Elysia()
    .use(globalRateLimit())
    .use(
      new Elysia({ prefix: "/webhooks" }).use(
        createIdpWebhook(SECRET, {
          authz: { invalidateCache: (pattern) => dropped.push(pattern) },
        }),
      ),
    );

const deliver = (
  app: ReturnType<typeof makeApp>,
  payload: Record<string, unknown>,
) => {
  const body = JSON.stringify(payload);
  return app.handle(
    new Request("http://localhost/webhooks/idp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idp-signature": createHmac("sha256", SECRET)
          .update(body)
          .digest("hex"),
      },
      body,
    }),
  );
};

const userDeleted = {
  eventType: "user.deleted",
  userId: DELETED,
  deletedAt: "2026-12-26T00:00:00.000Z",
  timestamp: "2026-12-26T00:00:00.000Z",
};

const namespaces: Record<string, string> = {};

const seedToken = async (organizationId: string, createdBy: string) => {
  const generated = generateApiToken();
  const [row] = await getDb()
    .insert(apiTokenTable)
    .values({
      name: `${createdBy} token`,
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      namespaceId: namespaces[organizationId]!,
      scope: "write",
      createdBy,
    })
    .returning({ id: apiTokenTable.id });
  return row!.id;
};

/** Which of `ids` are still active, sorted */
const active = async (ids: string[]) =>
  (
    await getDb()
      .select({ id: apiTokenTable.id, isActive: apiTokenTable.isActive })
      .from(apiTokenTable)
      .where(inArray(apiTokenTable.id, ids))
  )
    .filter((row) => row.isActive)
    .map((row) => row.id)
    .sort();

/** Every token row with its state, to show a rerun is a no-op */
const snapshot = () =>
  getDb()
    .select({
      id: apiTokenTable.id,
      isActive: apiTokenTable.isActive,
      updatedAt: apiTokenTable.updatedAt,
    })
    .from(apiTokenTable)
    .orderBy(apiTokenTable.id);

let deletedInA: string;
let deletedInB: string;
let otherInA: string;
const all = () => [deletedInA, deletedInB, otherInA];

beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE TABLE api_token, namespace CASCADE`);
  for (const organizationId of [ORG_A, ORG_B]) {
    const ns = await namespaceFactory.create(getDb(), {
      name: `ns-${organizationId.slice(0, 8)}`,
      organizationId,
    });
    namespaces[organizationId] = ns.id;
  }
  deletedInA = await seedToken(ORG_A, DELETED);
  deletedInB = await seedToken(ORG_B, DELETED);
  otherInA = await seedToken(ORG_A, OTHER);
});

describe("user.deleted", () => {
  test("deactivates every token the account minted and keeps the rest", async () => {
    const dropped: string[] = [];

    const res = await deliver(makeApp(dropped), userDeleted);

    expect(res.status).toBe(200);
    expect(await active(all())).toEqual([otherInA]);
    // The rows stay, so each workspace's token list still shows them
    expect((await snapshot()).length).toBe(3);
    expect(dropped).toEqual([`${DELETED}:`]);
  });

  test("a redelivery changes nothing", async () => {
    const app = makeApp();
    await deliver(app, userDeleted);
    const after = await snapshot();

    const res = await deliver(app, userDeleted);

    expect(res.status).toBe(200);
    expect(await snapshot()).toEqual(after);
  });

  test("a signed deletion naming no account is refused and changes nothing", async () => {
    const res = await deliver(makeApp(), { eventType: "user.deleted" });

    expect(res.status).toBe(400);
    expect((await active(all())).length).toBe(3);
  });

  test("a failed deactivation is a 500 that logs no query or params", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    await getDb().execute(sql`ALTER TABLE api_token RENAME TO api_token_moved`);

    try {
      const res = await deliver(makeApp(), userDeleted);

      expect(res.status).toBe(500);
      const logged = errorSpy.mock.calls.flat().map(String).join(" ");
      expect(logged).toContain("Vortex will retry");
      expect(logged).not.toContain("does not exist");
      expect(logged).not.toContain(DELETED);
    } finally {
      await getDb().execute(
        sql`ALTER TABLE api_token_moved RENAME TO api_token`,
      );
      errorSpy.mockRestore();
    }
  });
});
