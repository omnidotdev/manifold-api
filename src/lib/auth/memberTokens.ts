import { and, asc, eq, inArray, lt } from "drizzle-orm";

import { dbPool } from "lib/db";
import { apiTokenTable, namespaceTable } from "lib/db/schema";

/** A Gatekeeper organization id as the namespace table stores it */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deactivate the tokens a person minted for a workspace they were removed
 * from: their tokens on the workspace's namespaces that were created before the
 * removal. A token minted after they rejoined is newer than the removal, so a
 * late or replayed event leaves it alone. Idempotent: a redelivery deactivates
 * nothing.
 *
 * The use-time creator check (`creatorScopeCeiling`) already refuses these
 * tokens while Warden answers; this makes the refusal permanent and visible in
 * the token list
 *
 * @returns How many tokens were deactivated
 */
export const deactivateMemberTokens = async ({
  organizationId,
  userId,
  removedAt,
}: {
  organizationId: string;
  userId: string;
  /** When the removal happened (ISO 8601) */
  removedAt: string;
}): Promise<number> => {
  // namespace.organization_id is a uuid, so no namespace belongs to any other id
  if (!UUID_PATTERN.test(organizationId)) return 0;

  const deactivated = await dbPool
    .update(apiTokenTable)
    .set({ isActive: false, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(apiTokenTable.createdBy, userId),
        eq(apiTokenTable.isActive, true),
        lt(apiTokenTable.createdAt, removedAt),
        inArray(
          apiTokenTable.namespaceId,
          dbPool
            .select({ id: namespaceTable.id })
            .from(namespaceTable)
            .where(eq(namespaceTable.organizationId, organizationId)),
        ),
      ),
    )
    .returning({ id: apiTokenTable.id });

  return deactivated.length;
};

/**
 * Deactivate every token a deleted Gatekeeper account minted, in every
 * namespace. A token acts with its creator's role (`creatorScopeCeiling`), so
 * a deleted creator's tokens can do nothing; this makes the refusal permanent
 * and visible in each workspace's token list, which keeps the record. The
 * tokens are locked in id order before the update, so two deactivations that
 * share tokens wait on each other instead of deadlocking. Idempotent: a
 * redelivery finds no active token and deactivates nothing
 *
 * @returns How many tokens were deactivated
 */
export const deactivateAccountTokens = (userId: string): Promise<number> =>
  dbPool.transaction(async (tx) => {
    const locked = await tx
      .select({ id: apiTokenTable.id })
      .from(apiTokenTable)
      .where(
        and(
          eq(apiTokenTable.createdBy, userId),
          eq(apiTokenTable.isActive, true),
        ),
      )
      .orderBy(asc(apiTokenTable.id))
      .for("update");

    if (!locked.length) return 0;

    const deactivated = await tx
      .update(apiTokenTable)
      .set({ isActive: false, updatedAt: new Date().toISOString() })
      .where(
        inArray(
          apiTokenTable.id,
          locked.map(({ id }) => id),
        ),
      )
      .returning({ id: apiTokenTable.id });

    return deactivated.length;
  });
