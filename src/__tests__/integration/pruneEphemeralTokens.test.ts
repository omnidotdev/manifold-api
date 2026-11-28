import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { apiTokenTable } from "lib/db/schema";
import { pruneEphemeralTokens } from "lib/jobs/pruneEphemeralTokens";
import { namespaceFactory } from "test/factories";

const getDb = () => globalThis.__TEST_DATABASE__.db;

const DAY = 24 * 60 * 60 * 1000;

describe("pruneEphemeralTokens", () => {
  beforeEach(async () => {
    await getDb().execute(sql`TRUNCATE TABLE api_token, namespace CASCADE`);
  });

  test("deletes only platform tokens expired past the grace window", async () => {
    const ns = await namespaceFactory.create(getDb(), { name: "fractal-core" });
    const now = Date.now();
    const token = (createdBy: string, expiresAt: number | null) => ({
      name: createdBy,
      tokenHash: `${createdBy}-${expiresAt}`,
      tokenPrefix: "mf_testtest",
      namespaceId: ns.id,
      createdBy,
      expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    });
    await getDb()
      .insert(apiTokenTable)
      .values([
        token("broker:operator", now - 8 * DAY),
        token("broker:operator", now - 6 * DAY),
        token("broker:operator", now + DAY),
        token("broker:operator", null),
        token("system:scanner", now - 8 * DAY),
        token("system:scanner", now - DAY),
        token("user-1", now - 30 * DAY),
        token("oidc:ci", now - 30 * DAY),
      ]);

    expect(await pruneEphemeralTokens(getDb(), now)).toBe(2);

    const left = await getDb().select().from(apiTokenTable);
    expect(left).toHaveLength(6);
    expect(
      left.some(
        (row) =>
          row.createdBy !== "user-1" &&
          row.createdBy !== "oidc:ci" &&
          row.expiresAt !== null &&
          new Date(row.expiresAt).getTime() < now - 7 * DAY,
      ),
    ).toBe(false);
  });
});
