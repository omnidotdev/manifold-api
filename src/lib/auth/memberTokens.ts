import { and, asc, eq, inArray, isNull, lt } from "drizzle-orm";

import { dbPool } from "lib/db";
import {
  apiTokenTable,
  auditLogTable,
  namespaceTable,
  trustedPublisherTable,
} from "lib/db/schema";

import type { SQL } from "drizzle-orm";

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

type Tx = Parameters<Parameters<typeof dbPool.transaction>[0]>[0];

/** Lock the rows of `table` that `where` selects, in id order, returning their ids */
const lockIds = async (
  tx: Tx,
  table: typeof apiTokenTable | typeof trustedPublisherTable,
  where: SQL | undefined,
): Promise<string[]> =>
  (
    await tx
      .select({ id: table.id })
      .from(table)
      .where(where)
      .orderBy(asc(table.id))
      .for("update")
  ).map(({ id }) => id);

/** What deleting an account changed */
interface AccountDeletion {
  /** Its tokens, now inactive and authorless */
  tokens: number;
  /** Its trusted publishers, now inactive and authorless */
  publishers: number;
}

/**
 * End what a deleted Gatekeeper account made, in every namespace, in one
 * transaction: its tokens and its trusted publishers are deactivated and
 * lose their author (`createdBy` set null). A token acts with its creator's
 * role (`creatorScopeCeiling`), so a deleted creator's tokens could already
 * do nothing; a binding, though, mints from its CI identity alone, so
 * without this a deleted admin's own CI could keep publishing. The rows stay
 * in each workspace's lists, and an admin can add a binding back.
 *
 * Tokens, then trusted publishers, are locked in id order first, the order a
 * workspace deletion takes after its namespaces, so the two wait on each
 * other instead of deadlocking. Idempotent: a redelivery finds nothing the
 * account made and changes nothing
 */
export const deleteAccountData = (userId: string): Promise<AccountDeletion> =>
  dbPool.transaction(async (tx) => {
    const now = new Date().toISOString();

    const tokenIds = await lockIds(
      tx,
      apiTokenTable,
      eq(apiTokenTable.createdBy, userId),
    );
    const publisherIds = await lockIds(
      tx,
      trustedPublisherTable,
      eq(trustedPublisherTable.createdBy, userId),
    );

    const tokens = tokenIds.length
      ? await tx
          .update(apiTokenTable)
          .set({ isActive: false, createdBy: null, updatedAt: now })
          .where(inArray(apiTokenTable.id, tokenIds))
          .returning({ id: apiTokenTable.id })
      : [];
    const publishers = publisherIds.length
      ? await tx
          .update(trustedPublisherTable)
          .set({ isActive: false, createdBy: null, updatedAt: now })
          .where(inArray(trustedPublisherTable.id, publisherIds))
          .returning({ id: trustedPublisherTable.id })
      : [];

    return { tokens: tokens.length, publishers: publishers.length };
  });

/** What deleting a workspace changed */
interface WorkspaceDeletion {
  /** Its namespaces, now frozen */
  namespacesFrozen: number;
  /** Tokens on those namespaces that were still active */
  tokensDeactivated: number;
  /** Trusted publishers on those namespaces that were still active */
  publishersDeactivated: number;
  /** Its audit entries, deleted */
  auditEntriesDeleted: number;
}

/**
 * End a deleted Gatekeeper workspace, in one transaction: freeze its
 * namespaces (`frozenAt`, so nothing new is published into them; see
 * `resolveActiveToken`), deactivate every token and trusted publisher on
 * them, and delete the audit entries kept under its id. Published versions
 * stay readable: registries keep them immutable so dependents do not break.
 *
 * Its namespaces, then their tokens, then their trusted publishers, are
 * locked in id order first. Idempotent: a redelivery keeps the first freeze
 * time and finds nothing left to change
 */
export const deleteWorkspaceData = (
  organizationId: string,
): Promise<WorkspaceDeletion> =>
  dbPool.transaction(async (tx) => {
    const empty = {
      namespacesFrozen: 0,
      tokensDeactivated: 0,
      publishersDeactivated: 0,
      auditEntriesDeleted: 0,
    };

    // audit_log.organization_id is text, namespace.organization_id a uuid
    const audit = await tx
      .delete(auditLogTable)
      .where(eq(auditLogTable.organizationId, organizationId))
      .returning({ id: auditLogTable.id });

    if (!UUID_PATTERN.test(organizationId))
      return { ...empty, auditEntriesDeleted: audit.length };

    const namespaceIds = (
      await tx
        .select({ id: namespaceTable.id })
        .from(namespaceTable)
        .where(eq(namespaceTable.organizationId, organizationId))
        .orderBy(asc(namespaceTable.id))
        .for("update")
    ).map(({ id }) => id);

    if (!namespaceIds.length)
      return { ...empty, auditEntriesDeleted: audit.length };

    const now = new Date().toISOString();

    const tokenIds = await lockIds(
      tx,
      apiTokenTable,
      and(
        inArray(apiTokenTable.namespaceId, namespaceIds),
        eq(apiTokenTable.isActive, true),
      ),
    );
    const publisherIds = await lockIds(
      tx,
      trustedPublisherTable,
      and(
        inArray(trustedPublisherTable.namespaceId, namespaceIds),
        eq(trustedPublisherTable.isActive, true),
      ),
    );

    const frozen = await tx
      .update(namespaceTable)
      .set({ frozenAt: now, updatedAt: now })
      .where(
        and(
          inArray(namespaceTable.id, namespaceIds),
          isNull(namespaceTable.frozenAt),
        ),
      )
      .returning({ id: namespaceTable.id });

    if (tokenIds.length)
      await tx
        .update(apiTokenTable)
        .set({ isActive: false, updatedAt: now })
        .where(inArray(apiTokenTable.id, tokenIds));

    if (publisherIds.length)
      await tx
        .update(trustedPublisherTable)
        .set({ isActive: false, updatedAt: now })
        .where(inArray(trustedPublisherTable.id, publisherIds));

    return {
      namespacesFrozen: frozen.length,
      tokensDeactivated: tokenIds.length,
      publishersDeactivated: publisherIds.length,
      auditEntriesDeleted: audit.length,
    };
  });
