import { and, inArray, like, lt, or } from "drizzle-orm";

import { dbPool } from "lib/db";
import { apiTokenTable } from "lib/db/schema";
import { SCAN_TOKEN_CREATOR } from "lib/scan/token";

/** Default prune interval: 6 hours */
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** How long an expired token row is kept before it is deleted: 7 days */
const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * `createdBy` prefixes of the tokens the platform mints for itself, one per
 * build, deploy, or scan: the registry token broker (`broker:<subject>`) and
 * the scan worker. Their rows pile up but are dead once expired, and the
 * audit log keeps every brokered mint
 */
const EPHEMERAL_CREATOR_PREFIXES: readonly string[] = [
  "broker:",
  SCAN_TOKEN_CREATOR,
];

/** Rows deleted per statement */
const BATCH_SIZE = 500;

/**
 * Delete platform-minted tokens that expired more than {@link GRACE_MS} ago.
 * Tokens anyone else created (users, trusted publishing) are never touched,
 * expired or not, and a token without an expiry is never deleted
 *
 * @returns Count of deleted rows
 */
export const pruneEphemeralTokens = async (
  db: typeof dbPool = dbPool,
  now: number = Date.now(),
): Promise<number> => {
  const cutoff = new Date(now - GRACE_MS).toISOString();
  const expired = and(
    or(
      ...EPHEMERAL_CREATOR_PREFIXES.map((prefix) =>
        like(apiTokenTable.createdBy, `${prefix}%`),
      ),
    ),
    lt(apiTokenTable.expiresAt, cutoff),
  );

  let total = 0;
  for (;;) {
    const batch = await db
      .select({ id: apiTokenTable.id })
      .from(apiTokenTable)
      .where(expired)
      .limit(BATCH_SIZE);
    if (batch.length === 0) return total;
    await db.delete(apiTokenTable).where(
      inArray(
        apiTokenTable.id,
        batch.map((row) => row.id),
      ),
    );
    total += batch.length;
  }
};

/**
 * Start periodic pruning of expired platform-minted tokens.
 * @param intervalMs - Prune interval (default: 6 hours)
 * @returns Timer reference for stopping
 */
export const startEphemeralTokenPrune = (
  intervalMs: number = DEFAULT_INTERVAL_MS,
): Timer => {
  const run = async () => {
    try {
      const pruned = await pruneEphemeralTokens();
      if (pruned > 0) {
        // biome-ignore lint/suspicious/noConsole: background job logging
        console.log(`[tokens] Pruned ${pruned} expired platform token(s)`);
      }
    } catch (err) {
      console.error("[tokens] Failed to prune expired platform tokens:", err);
    }
  };

  run();
  return setInterval(run, intervalMs);
};
