import { and, eq, inArray, lt } from "drizzle-orm";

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
