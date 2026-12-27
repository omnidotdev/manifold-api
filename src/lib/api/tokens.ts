import { and, eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { verifyTokenRouteToken } from "lib/auth/gatekeeperToken";
import { generateApiToken } from "lib/auth/token";
import { enforceApiTokenLimit } from "lib/billing";
import { protectRoutes } from "lib/config/env.config";
import { dbPool } from "lib/db";
import {
  apiTokenTable,
  isValidScope,
  namespaceTable,
  repositoryTable,
} from "lib/db/schema";
import { orgIdsFromClaims } from "lib/graphql/plugins/authentication.plugin";
import describeError from "lib/logging/describeError";
import { authz as defaultAuthz } from "lib/providers";

import type { GatekeeperTokenCheck } from "lib/auth/gatekeeperToken";
import type { TokenScope } from "lib/db/schema";

/** The slice of the authz provider the mint check needs (injectable for tests) */
type AuthzCheck = Pick<NonNullable<typeof defaultAuthz>, "checkPermission">;

/** A signed-in user, as Gatekeeper's userinfo describes them */
interface TokenUser {
  id: string;
  /** Gatekeeper organization ids the user is a member of */
  organizations: string[];
}

/**
 * Extract bearer token from Authorization header.
 */
const extractBearerToken = (authHeader: string | null): string | null => {
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice(7);
};

/**
 * Resolve the user and their organizations from a Gatekeeper access token:
 * the same JWT check as GraphQL (signature, issuer, an audience this API
 * accepts), then userinfo for the claims. An opaque token is refused in
 * `enforce` and logged in `log`. Any refusal or failure is null
 */
const resolveUserFromJwt = async (
  token: string,
  verifyToken: GatekeeperTokenCheck,
): Promise<TokenUser | null> => {
  try {
    const { claims } = await verifyToken(token);
    return {
      id: claims.sub,
      organizations: orgIdsFromClaims(claims as Record<string, unknown>),
    };
  } catch {
    return null;
  }
};

/** Why a token may not be minted, as an HTTP status and message */
type MintRefusal = { status: 403; error: string };

/** Workspace check overrides (tests) */
interface WorkspaceCheckDeps {
  authz?: AuthzCheck;
  enforce?: boolean;
}

/**
 * Whether `user` is an owner or admin of the workspace `organizationId`: a
 * member by their session's claims and, when the authz provider (Warden) is
 * configured, an admin or owner there. No workspace (null) belongs to no
 * caller. An ungated single-owner instance (`PROTECT_ROUTES` off) has no
 * workspace to isolate and skips the checks, as the GraphQL scope does. A
 * Warden failure refuses
 */
const isWorkspaceAdmin = async (
  user: TokenUser,
  organizationId: string | null,
  { authz = defaultAuthz, enforce = protectRoutes }: WorkspaceCheckDeps = {},
): Promise<boolean> => {
  if (!enforce) return true;
  if (!organizationId || !user.organizations.includes(organizationId)) {
    return false;
  }
  if (!authz) return true;

  try {
    return (
      (await authz.checkPermission(
        user.id,
        "organization",
        organizationId,
        "admin",
      )) ||
      (await authz.checkPermission(
        user.id,
        "organization",
        organizationId,
        "owner",
      ))
    );
  } catch (err) {
    console.error(
      "[Tokens] Workspace role check failed, refusing:",
      describeError(err),
    );
    return false;
  }
};

/**
 * Whether `user` may mint a token for a namespace owned by `namespaceOrg`.
 *
 * A token acts for its namespace, so minting one is the same act as the
 * GraphQL `createApiToken` mutation and takes the same checks: the caller must
 * be an owner or admin of the namespace's workspace ({@link isWorkspaceAdmin})
 */
export const authorizeTokenMint = async (
  user: TokenUser,
  namespaceOrg: string | null,
  deps: WorkspaceCheckDeps = {},
): Promise<MintRefusal | null> =>
  (await isWorkspaceAdmin(user, namespaceOrg, deps))
    ? null
    : { status: 403, error: "Not authorized for this namespace" };

/** Token columns a list returns (never the hash) */
const TOKEN_LIST_COLUMNS = {
  id: apiTokenTable.id,
  name: apiTokenTable.name,
  tokenPrefix: apiTokenTable.tokenPrefix,
  namespaceId: apiTokenTable.namespaceId,
  repositoryId: apiTokenTable.repositoryId,
  scope: apiTokenTable.scope,
  isActive: apiTokenTable.isActive,
  lastUsedAt: apiTokenTable.lastUsedAt,
  createdAt: apiTokenTable.createdAt,
  expiresAt: apiTokenTable.expiresAt,
};

/**
 * API tokens REST endpoints.
 *
 * These endpoints manage API tokens for service account authentication.
 * They sit alongside the GraphQL API because token creation requires
 * returning the plaintext token (which shouldn't be stored or exposed via GraphQL).
 */
export const createTokensApi = ({
  authz,
  verifyToken = verifyTokenRouteToken,
}: {
  authz?: AuthzCheck;
  /** Gatekeeper access token check override (tests) */
  verifyToken?: GatekeeperTokenCheck;
} = {}) =>
  new Elysia({ prefix: "/api/tokens" })
    // create a new API token
    .post(
      "/",
      async ({ body, headers, set }) => {
        const authToken = extractBearerToken(headers.authorization ?? null);
        if (!authToken || authToken.startsWith("mf_")) {
          set.status = 401;
          return {
            error: "User authentication required (JWT, not API token)",
          };
        }

        const user = await resolveUserFromJwt(authToken, verifyToken);
        if (!user) {
          set.status = 401;
          return { error: "Invalid or expired JWT" };
        }

        const {
          name,
          namespaceId,
          repositoryId,
          scope,
          description,
          expiresAt,
        } = body;

        if (!isValidScope(scope)) {
          set.status = 400;
          return { error: "Invalid scope. Must be read, write, or admin" };
        }

        const [namespace] = await dbPool
          .select({ organizationId: namespaceTable.organizationId })
          .from(namespaceTable)
          .where(eq(namespaceTable.id, namespaceId));
        if (!namespace) {
          set.status = 404;
          return { error: "Namespace not found" };
        }

        // The token acts for the namespace, so the caller must be able to act
        // for it too: a token for any namespace id would let any signed-in
        // user write to every namespace's images and packages
        const refusal = await authorizeTokenMint(
          user,
          namespace.organizationId,
          authz ? { authz } : {},
        );
        if (refusal) {
          set.status = refusal.status;
          return { error: refusal.error };
        }

        // A repository scope must name a repository of this namespace
        if (repositoryId) {
          const [repository] = await dbPool
            .select({ id: repositoryTable.id })
            .from(repositoryTable)
            .where(
              and(
                eq(repositoryTable.id, repositoryId),
                eq(repositoryTable.namespaceId, namespaceId),
              ),
            );
          if (!repository) {
            set.status = 400;
            return { error: "Repository is not in this namespace" };
          }
        }

        // Check billing limits for API token creation. max_api_tokens is an ORG
        // limit, so enforcement counts across every namespace the org owns.
        if (namespace.organizationId) {
          const limitError = await enforceApiTokenLimit(
            namespace.organizationId,
          );
          if (limitError) {
            set.status = limitError.status;
            return limitError.body;
          }
        }

        // generate token
        const token = generateApiToken();

        // insert into database
        const [created] = await dbPool
          .insert(apiTokenTable)
          .values({
            name,
            tokenHash: token.hash,
            tokenPrefix: token.prefix,
            namespaceId,
            repositoryId: repositoryId ?? null,
            scope: scope as TokenScope,
            createdBy: user.id,
            description: description ?? null,
            expiresAt: expiresAt ?? null,
          })
          .returning({
            id: apiTokenTable.id,
            name: apiTokenTable.name,
            tokenPrefix: apiTokenTable.tokenPrefix,
            namespaceId: apiTokenTable.namespaceId,
            repositoryId: apiTokenTable.repositoryId,
            scope: apiTokenTable.scope,
            createdAt: apiTokenTable.createdAt,
            expiresAt: apiTokenTable.expiresAt,
          });

        // return token with plaintext (SHOW ONCE)
        return {
          token: created,
          plaintextToken: token.plaintext,
          warning: "Store this token securely. It cannot be retrieved again.",
        };
      },
      {
        body: t.Object({
          name: t.String({ minLength: 1, maxLength: 255 }),
          namespaceId: t.String({ format: "uuid" }),
          repositoryId: t.Optional(t.String({ format: "uuid" })),
          scope: t.String(),
          description: t.Optional(t.String({ maxLength: 1000 })),
          expiresAt: t.Optional(t.String()),
        }),
      },
    )
    // List the caller's own tokens (without plaintext), or, with
    // `organizationId`, every token of that workspace for its owners and
    // admins, so they can find and revoke a token whoever minted it
    .get(
      "/",
      async ({ headers, query, set }) => {
        const authToken = extractBearerToken(headers.authorization ?? null);
        if (!authToken || authToken.startsWith("mf_")) {
          set.status = 401;
          return { error: "User authentication required" };
        }

        const user = await resolveUserFromJwt(authToken, verifyToken);
        if (!user) {
          set.status = 401;
          return { error: "Invalid or expired JWT" };
        }

        const { organizationId } = query;
        if (organizationId !== undefined) {
          if (
            !(await isWorkspaceAdmin(
              user,
              organizationId,
              authz ? { authz } : {},
            ))
          ) {
            set.status = 403;
            return { error: "Not authorized for this workspace" };
          }

          const tokens = await dbPool
            .select({
              ...TOKEN_LIST_COLUMNS,
              createdBy: apiTokenTable.createdBy,
            })
            .from(apiTokenTable)
            .innerJoin(
              namespaceTable,
              eq(apiTokenTable.namespaceId, namespaceTable.id),
            )
            .where(eq(namespaceTable.organizationId, organizationId));

          return { tokens };
        }

        const tokens = await dbPool
          .select(TOKEN_LIST_COLUMNS)
          .from(apiTokenTable)
          .where(eq(apiTokenTable.createdBy, user.id));

        return { tokens };
      },
      {
        query: t.Object({
          organizationId: t.Optional(t.String({ format: "uuid" })),
        }),
      },
    )
    // Revoke a token: the caller's own, or any token of a workspace the
    // caller is an owner or admin of
    .delete(
      "/:id",
      async ({ params, headers, set }) => {
        const authToken = extractBearerToken(headers.authorization ?? null);
        if (!authToken || authToken.startsWith("mf_")) {
          set.status = 401;
          return { error: "User authentication required" };
        }

        const user = await resolveUserFromJwt(authToken, verifyToken);
        if (!user) {
          set.status = 401;
          return { error: "Invalid or expired JWT" };
        }

        const [target] = await dbPool
          .select({
            createdBy: apiTokenTable.createdBy,
            organizationId: namespaceTable.organizationId,
          })
          .from(apiTokenTable)
          .innerJoin(
            namespaceTable,
            eq(apiTokenTable.namespaceId, namespaceTable.id),
          )
          .where(eq(apiTokenTable.id, params.id));

        const mayRevoke =
          !!target &&
          (target.createdBy === user.id ||
            (await isWorkspaceAdmin(
              user,
              target.organizationId,
              authz ? { authz } : {},
            )));

        // One answer for a token that does not exist and one the caller may
        // not revoke, so the route does not reveal other workspaces' tokens
        if (!mayRevoke) {
          set.status = 404;
          return { error: "Token not found or not revocable by user" };
        }

        const [updated] = await dbPool
          .update(apiTokenTable)
          .set({
            isActive: false,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(apiTokenTable.id, params.id))
          .returning({
            id: apiTokenTable.id,
            name: apiTokenTable.name,
            isActive: apiTokenTable.isActive,
          });

        return { token: updated, message: "Token revoked successfully" };
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
      },
    );

const tokensApi = createTokensApi();

export default tokensApi;
