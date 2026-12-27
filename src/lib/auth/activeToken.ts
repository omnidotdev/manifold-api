import { and, eq, gt, isNull, or } from "drizzle-orm";

import { hashToken, isValidTokenFormat } from "lib/auth/token";
import { protectRoutes } from "lib/config/env.config";
import { dbPool } from "lib/db";
import { apiTokenTable, namespaceTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";
import { authz as defaultAuthz } from "lib/providers";

import type { TokenScope } from "lib/db/schema";

/** The slice of the authz provider the creator check needs (injectable for tests) */
type CreatorAuthz = Pick<NonNullable<typeof defaultAuthz>, "checkPermission">;

/** What the creator check runs against; defaults to the shared Warden client */
export interface CreatorCheckDeps {
  authz?: CreatorAuthz;
  /** Whether workspaces are enforced at all (`PROTECT_ROUTES`) */
  enforce?: boolean;
}

/**
 * `createdBy` prefixes of tokens no person minted: the platform's own (the
 * registry token broker, the scanner, seeds), OIDC trusted publishing, and
 * operator scripts. A person's token carries their Gatekeeper user id
 */
const MACHINE_TOKEN_CREATOR_PREFIXES: readonly string[] = [
  "broker:",
  "system:",
  "oidc:",
  "script:",
];

/** Whether a token row with this `createdBy` was minted by a person */
const isPersonToken = (createdBy: string): boolean =>
  !MACHINE_TOKEN_CREATOR_PREFIXES.some((prefix) =>
    createdBy.startsWith(prefix),
  );

/**
 * The strongest scope a token may still act with, or null when its creator no
 * longer holds any role in the workspace that owns the token's namespace.
 *
 * A person's token acts for that workspace, so it is only as good as its
 * creator's current role there: a member's role covers `read` and `write`
 * (members create and update a workspace's repositories, artifacts and tags),
 * an admin's or owner's covers `admin` too. A creator who left the workspace
 * leaves their tokens with nothing, and a demoted admin's `admin` token acts
 * as `write`. Warden answers on every use (cached for two minutes by the
 * provider, and dropped at once by a membership event from the identity
 * provider), so this holds even when an event is missed, and a Warden failure
 * refuses the token.
 *
 * A token whose creator's account was deleted (`createdBy` null) is always
 * refused: it can no longer be told apart from a machine token by its creator.
 *
 * Nothing is checked for a token no person minted, for a namespace that
 * belongs to no workspace (there is no membership to lose), or on an instance
 * without workspaces (`PROTECT_ROUTES` off) or without Warden (warned at boot)
 */
export const creatorScopeCeiling = async (
  token: {
    createdBy: string | null;
    organizationId: string | null;
    scope: TokenScope;
  },
  { authz = defaultAuthz, enforce = protectRoutes }: CreatorCheckDeps = {},
): Promise<TokenScope | null> => {
  if (token.createdBy === null) return null;

  if (
    !enforce ||
    !authz ||
    !token.organizationId ||
    !isPersonToken(token.createdBy)
  ) {
    return token.scope;
  }

  try {
    if (
      token.scope === "admin" &&
      (await authz.checkPermission(
        token.createdBy,
        "organization",
        token.organizationId,
        "admin",
      ))
    ) {
      return "admin";
    }

    const isMember = await authz.checkPermission(
      token.createdBy,
      "organization",
      token.organizationId,
      "member",
    );
    if (!isMember) return null;

    return token.scope === "admin" ? "write" : token.scope;
  } catch (err) {
    console.error(
      "[Auth] Token creator role check failed, refusing the token:",
      describeError(err),
    );
    return null;
  }
};

/** A token that may act now, with the scope it may act with */
export interface ActiveToken {
  id: string;
  name: string;
  namespaceId: string;
  repositoryId: string | null;
  /**
   * The token's scope, lowered to what its creator's current role allows, and
   * to `read` in a frozen namespace
   */
  scope: TokenScope;
  createdBy: string;
  /** Workspace that owns the token's namespace, null when none does */
  organizationId: string | null;
}

/**
 * Resolve a plaintext `mf_` token to the token it names, or null when it is
 * malformed, unknown, deactivated, expired, or its creator no longer holds a
 * role in the namespace's workspace ({@link creatorScopeCeiling}). Every
 * registry and GraphQL path authenticates through this, so none can skip the
 * creator check. In a namespace frozen by its workspace's deletion every token
 * acts as `read`, so nothing new is published there while what it published
 * stays readable
 */
export const resolveActiveToken = async (
  plaintext: string,
  deps: CreatorCheckDeps = {},
): Promise<ActiveToken | null> => {
  if (!isValidTokenFormat(plaintext)) return null;

  const [row] = await dbPool
    .select({
      id: apiTokenTable.id,
      name: apiTokenTable.name,
      namespaceId: apiTokenTable.namespaceId,
      repositoryId: apiTokenTable.repositoryId,
      scope: apiTokenTable.scope,
      createdBy: apiTokenTable.createdBy,
      organizationId: namespaceTable.organizationId,
      frozenAt: namespaceTable.frozenAt,
    })
    .from(apiTokenTable)
    .innerJoin(namespaceTable, eq(apiTokenTable.namespaceId, namespaceTable.id))
    .where(
      and(
        eq(apiTokenTable.tokenHash, hashToken(plaintext)),
        eq(apiTokenTable.isActive, true),
        or(
          isNull(apiTokenTable.expiresAt),
          gt(apiTokenTable.expiresAt, new Date().toISOString()),
        ),
      ),
    )
    .limit(1);

  if (!row) return null;

  const { frozenAt, createdBy, ...token } = row;
  // An authorless token belongs to a deleted account
  if (createdBy === null) return null;

  const scope = await creatorScopeCeiling(
    {
      createdBy,
      organizationId: row.organizationId,
      scope: row.scope as TokenScope,
    },
    deps,
  );
  if (!scope) return null;

  return { ...token, createdBy, scope: frozenAt ? "read" : scope };
};

/** Record that a token authorized a request (best effort, never blocks it) */
export const markTokenUsed = (id: string): void => {
  void dbPool
    .update(apiTokenTable)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(apiTokenTable.id, id))
    .catch((err) =>
      console.error("[Auth] Failed to update lastUsedAt:", describeError(err)),
    );
};
