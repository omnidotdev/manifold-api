import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";

import { generateApiToken } from "lib/auth/token";
import { apiTokenTable } from "lib/db/schema";
import { createIdpWebhook } from "lib/idp/webhooks";
import { namespaceFactory } from "test/factories";

/**
 * A member removed from a workspace loses the tokens they minted for its
 * namespaces, and a role change makes their tokens re-check with Warden, so a
 * departed member can never keep pushing to the workspace's namespaces
 */

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const SECRET = "test-idp-member-secret";
const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CREATOR = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const REMOVED_AT = "2026-12-14T12:00:00.000Z";
const BEFORE = "2026-12-01T00:00:00.000Z";
const AFTER = "2026-12-14T13:00:00.000Z";

/** A Warden client stand-in recording which cached answers were dropped */
const cachedWarden = () => {
  const dropped: string[] = [];
  return {
    dropped,
    authz: { invalidateCache: (pattern: string) => dropped.push(pattern) },
  };
};

const deliver = (
  app: ReturnType<typeof createIdpWebhook>,
  payload: Record<string, unknown>,
) => {
  const body = JSON.stringify(payload);
  return app.handle(
    new Request("http://localhost/idp", {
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

const namespaces: Record<string, string> = {};

/** Seed a token on the namespace of `organizationId`; returns its row id */
const seedToken = async (
  organizationId: string,
  createdBy: string,
  createdAt: string,
) => {
  const generated = generateApiToken();
  const [row] = await getDb()
    .insert(apiTokenTable)
    .values({
      name: `${createdBy} at ${createdAt}`,
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      namespaceId: namespaces[organizationId]!,
      scope: "write",
      createdBy,
      createdAt,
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

let creatorInA: string;
let creatorInAAfterRejoin: string;
let otherInA: string;
let creatorInB: string;
const all = () => [creatorInA, creatorInAAfterRejoin, otherInA, creatorInB];

beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE TABLE api_token, namespace CASCADE`);
  for (const organizationId of [ORG_A, ORG_B]) {
    const ns = await namespaceFactory.create(getDb(), {
      name: `ns-${organizationId.slice(0, 8)}`,
      organizationId,
    });
    namespaces[organizationId] = ns.id;
  }
  creatorInA = await seedToken(ORG_A, CREATOR, BEFORE);
  creatorInAAfterRejoin = await seedToken(ORG_A, CREATOR, AFTER);
  otherInA = await seedToken(ORG_A, OTHER, BEFORE);
  creatorInB = await seedToken(ORG_B, CREATOR, BEFORE);
});

describe("member.removed", () => {
  test("deactivates the member's tokens for that workspace minted before the removal", async () => {
    const { authz, dropped } = cachedWarden();
    const app = createIdpWebhook(SECRET, { authz });

    const res = await deliver(app, {
      eventType: "member.removed",
      organizationId: ORG_A,
      userId: CREATOR,
      timestamp: REMOVED_AT,
    });

    expect(res.status).toBe(200);
    expect(await active(all())).toEqual(
      [creatorInAAfterRejoin, otherInA, creatorInB].sort(),
    );
    expect(dropped).toEqual([`${CREATOR}:organization:${ORG_A}:`]);
  });

  test("a redelivery changes nothing more", async () => {
    const app = createIdpWebhook(SECRET, cachedWarden());
    const event = {
      eventType: "member.removed",
      organizationId: ORG_A,
      userId: CREATOR,
      timestamp: REMOVED_AT,
    };

    await deliver(app, event);
    const res = await deliver(app, event);

    expect(res.status).toBe(200);
    expect(await active(all())).toEqual(
      [creatorInAAfterRejoin, otherInA, creatorInB].sort(),
    );
  });

  test("without a readable time the removal is ordered at receipt", async () => {
    const app = createIdpWebhook(SECRET, cachedWarden());

    const res = await deliver(app, {
      eventType: "member.removed",
      organizationId: ORG_A,
      userId: CREATOR,
      timestamp: "not a time",
    });

    expect(res.status).toBe(200);
    expect(await active(all())).toEqual([otherInA, creatorInB].sort());
  });

  test("an event naming no member is refused and changes nothing", async () => {
    const app = createIdpWebhook(SECRET, cachedWarden());

    const res = await deliver(app, {
      eventType: "member.removed",
      organizationId: ORG_A,
      timestamp: REMOVED_AT,
    });

    expect(res.status).toBe(400);
    expect((await active(all())).length).toBe(4);
  });

  test("a workspace id no namespace can carry is acknowledged without effect", async () => {
    const app = createIdpWebhook(SECRET, cachedWarden());

    const res = await deliver(app, {
      eventType: "member.removed",
      organizationId: "org_not_a_uuid",
      userId: CREATOR,
      timestamp: REMOVED_AT,
    });

    expect(res.status).toBe(200);
    expect((await active(all())).length).toBe(4);
  });
});

describe("member.role_changed", () => {
  test("drops the member's cached roles and keeps their tokens", async () => {
    const { authz, dropped } = cachedWarden();
    const app = createIdpWebhook(SECRET, { authz });

    const res = await deliver(app, {
      eventType: "member.role_changed",
      organizationId: ORG_A,
      userId: CREATOR,
      timestamp: REMOVED_AT,
    });

    expect(res.status).toBe(200);
    expect(dropped).toEqual([`${CREATOR}:organization:${ORG_A}:`]);
    expect((await active(all())).length).toBe(4);
  });
});
