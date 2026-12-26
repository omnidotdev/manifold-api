import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { resolveActiveToken } from "lib/auth/activeToken";
import { generateApiToken } from "lib/auth/token";
import {
  apiTokenTable,
  auditLogTable,
  namespaceTable,
  oidcIssuerTable,
  trustedPublisherTable,
} from "lib/db/schema";
import { createIdpWebhook } from "lib/idp/webhooks";
import { globalRateLimit } from "lib/middleware/clientKey";
import { namespaceFactory } from "test/factories";

/**
 * A deleted Omni account loses every token and trusted publisher it made, in
 * every workspace, and is detached from them; a deleted workspace's
 * namespaces are frozen, their tokens and trusted publishers deactivated,
 * and its audit entries deleted, while what it published stays readable.
 * Mounted the way the server mounts it, behind the global rate limiter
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

const seedToken = async (
  organizationId: string,
  createdBy: string,
  plaintexts?: Record<string, string>,
) => {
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
  if (plaintexts) plaintexts[row!.id] = generated.plaintext;
  return row!.id;
};

let issuerId: string;

const seedPublisher = async (organizationId: string, createdBy: string) => {
  const [row] = await getDb()
    .insert(trustedPublisherTable)
    .values({
      namespaceId: namespaces[organizationId]!,
      issuerId,
      subject: `ci:${createdBy}`,
      createdBy,
    })
    .returning({ id: trustedPublisherTable.id });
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

/** Every row a deletion touches with its state, to show a rerun is a no-op */
const snapshot = async () => ({
  tokens: await getDb()
    .select({
      id: apiTokenTable.id,
      isActive: apiTokenTable.isActive,
      createdBy: apiTokenTable.createdBy,
      updatedAt: apiTokenTable.updatedAt,
    })
    .from(apiTokenTable)
    .orderBy(apiTokenTable.id),
  publishers: await getDb()
    .select({
      id: trustedPublisherTable.id,
      isActive: trustedPublisherTable.isActive,
      createdBy: trustedPublisherTable.createdBy,
      updatedAt: trustedPublisherTable.updatedAt,
    })
    .from(trustedPublisherTable)
    .orderBy(trustedPublisherTable.id),
  namespaces: await getDb()
    .select({ id: namespaceTable.id, frozenAt: namespaceTable.frozenAt })
    .from(namespaceTable)
    .orderBy(namespaceTable.id),
  audit: await getDb()
    .select({ id: auditLogTable.id })
    .from(auditLogTable)
    .orderBy(auditLogTable.id),
});

let deletedInA: string;
let deletedInB: string;
let otherInA: string;
let otherInB: string;
let publisherDeletedInA: string;
let publisherOtherInA: string;
let publisherOtherInB: string;
const plaintexts: Record<string, string> = {};
const all = () => [deletedInA, deletedInB, otherInA, otherInB];
const allPublishers = () => [
  publisherDeletedInA,
  publisherOtherInA,
  publisherOtherInB,
];

/** Which of `ids` are still active trusted publishers, sorted */
const activePublishers = async (ids: string[]) =>
  (
    await getDb()
      .select({
        id: trustedPublisherTable.id,
        isActive: trustedPublisherTable.isActive,
      })
      .from(trustedPublisherTable)
      .where(inArray(trustedPublisherTable.id, ids))
  )
    .filter((row) => row.isActive)
    .map((row) => row.id)
    .sort();

beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE TABLE api_token, trusted_publisher, oidc_issuer, audit_log, namespace CASCADE`,
  );
  const [issuer] = await getDb()
    .insert(oidcIssuerTable)
    .values({ issuer: "https://ci.test", audience: "manifold" })
    .returning({ id: oidcIssuerTable.id });
  issuerId = issuer!.id;
  for (const organizationId of [ORG_A, ORG_B]) {
    const ns = await namespaceFactory.create(getDb(), {
      name: `ns-${organizationId.slice(0, 8)}`,
      organizationId,
    });
    namespaces[organizationId] = ns.id;
  }
  deletedInA = await seedToken(ORG_A, DELETED);
  deletedInB = await seedToken(ORG_B, DELETED);
  otherInA = await seedToken(ORG_A, OTHER, plaintexts);
  otherInB = await seedToken(ORG_B, OTHER, plaintexts);
  publisherDeletedInA = await seedPublisher(ORG_A, DELETED);
  publisherOtherInA = await seedPublisher(ORG_A, OTHER);
  publisherOtherInB = await seedPublisher(ORG_B, OTHER);
  await getDb()
    .insert(auditLogTable)
    .values([
      { organizationId: ORG_A, userId: OTHER, action: "publish", resource: "a" },
      { organizationId: ORG_B, userId: OTHER, action: "publish", resource: "b" },
    ]);
});

describe("user.deleted", () => {
  test("deactivates and detaches every token and trusted publisher the account made", async () => {
    const dropped: string[] = [];

    const res = await deliver(makeApp(dropped), userDeleted);

    expect(res.status).toBe(200);
    expect(await active(all())).toEqual([otherInA, otherInB].sort());
    expect(await activePublishers(allPublishers())).toEqual(
      [publisherOtherInA, publisherOtherInB].sort(),
    );

    // The rows stay in each workspace's lists, without their author
    const after = await snapshot();
    expect(after.tokens.length).toBe(4);
    expect(after.publishers.length).toBe(3);
    for (const row of [...after.tokens, ...after.publishers]) {
      expect(row.createdBy === null).toBe(
        [deletedInA, deletedInB, publisherDeletedInA].includes(row.id),
      );
    }
    expect(after.tokens.some((row) => row.createdBy === DELETED)).toBe(false);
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
    expect((await active(all())).length).toBe(4);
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

const organizationDeleted = {
  eventType: "organization.deleted",
  organizationId: ORG_A,
  deletedAt: "2026-12-26T00:00:00.000Z",
};

describe("organization.deleted", () => {
  test("freezes the workspace's namespaces, ends its tokens and publishers, and deletes its audit entries", async () => {
    const res = await deliver(makeApp(), organizationDeleted);

    expect(res.status).toBe(200);
    expect(await active(all())).toEqual([deletedInB, otherInB].sort());
    expect(await activePublishers(allPublishers())).toEqual([
      publisherOtherInB,
    ]);

    const after = await snapshot();
    const frozen = Object.fromEntries(
      after.namespaces.map(({ id, frozenAt }) => [id, frozenAt !== null]),
    );
    expect(frozen).toEqual({
      [namespaces[ORG_A]!]: true,
      [namespaces[ORG_B]!]: false,
    });

    const audit = await getDb()
      .select({ organizationId: auditLogTable.organizationId })
      .from(auditLogTable);
    expect(audit).toEqual([{ organizationId: ORG_B }]);
  });

  test("a redelivery changes nothing, keeping the first freeze time", async () => {
    const app = makeApp();
    await deliver(app, organizationDeleted);
    const after = await snapshot();

    const res = await deliver(app, organizationDeleted);

    expect(res.status).toBe(200);
    expect(await snapshot()).toEqual(after);
  });

  test("a frozen namespace stays readable but takes no writes", async () => {
    await deliver(makeApp(), organizationDeleted);

    // A token minted after the freeze, as the broker or a script could
    const minted: Record<string, string> = {};
    const lateToken = await seedToken(ORG_A, "broker:ci", minted);
    const resolved = await resolveActiveToken(minted[lateToken]!, {
      enforce: false,
    });

    expect(resolved?.scope).toBe("read");

    // Another workspace's tokens keep their scope
    const untouched = await resolveActiveToken(plaintexts[otherInB]!, {
      enforce: false,
    });
    expect(untouched?.scope).toBe("write");
  });

  test("a signed deletion naming no workspace is refused and changes nothing", async () => {
    const before = await snapshot();

    const res = await deliver(makeApp(), { eventType: "organization.deleted" });

    expect(res.status).toBe(400);
    expect(await snapshot()).toEqual(before);
  });
});

describe("resolveActiveToken", () => {
  test("refuses a token whose creator's account was deleted", async () => {
    const minted: Record<string, string> = {};
    const id = await seedToken(ORG_B, DELETED, minted);
    await getDb()
      .update(apiTokenTable)
      .set({ createdBy: null })
      .where(inArray(apiTokenTable.id, [id]));

    expect(
      await resolveActiveToken(minted[id]!, { enforce: false }),
    ).toBeNull();
  });
});
