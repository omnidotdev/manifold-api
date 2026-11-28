import { and, eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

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
import { authz as defaultAuthz } from "lib/providers";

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
 * Resolve the user and their organizations from a Gatekeeper access token by
 * calling the userinfo endpoint, which validates the token on Gatekeeper's side.
 */
const resolveUserFromJwt = async (token: string): Promise<TokenUser | null> => {
  const authBaseUrl = process.env.AUTH_BASE_URL;
  if (!authBaseUrl) return null;

  try {
    const response = await fetch(`${authBaseUrl}/oauth2/userinfo`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Record<string, unknown>;
    return typeof data.sub === "string"
      ? { id: data.sub, organizations: orgIdsFromClaims(data) }
      : null;
  } catch {
    return null;
  }
};

/** Why a token may not be minted, as an HTTP status and message */
type MintRefusal = { status: 403; error: string };

/**
 * Whether `user` may mint a token for a namespace owned by `namespaceOrg`.
 *
 * A token acts for its namespace, so minting one is the same act as the
 * GraphQL `createApiToken` mutation and takes the same checks: the caller must
 * be a member of the namespace's organization and, when the authz provider
 * (Warden) is configured, an admin or owner of it. A namespace with no
 * organization belongs to no workspace and so to no caller. An ungated
 * single-owner instance (`PROTECT_ROUTES` off) has no workspace to isolate and
 * skips the checks, as the GraphQL scope does
 */
export const authorizeTokenMint = async (
  user: TokenUser,
  namespaceOrg: string | null,
  {
    authz = defaultAuthz,
    enforce = protectRoutes,
  }: { authz?: AuthzCheck; enforce?: boolean } = {},
): Promise<MintRefusal | null> => {
  if (!enforce) return null;

  const refused: MintRefusal = {
    status: 403,
    error: "Not authorized for this namespace",
  };
  if (!namespaceOrg || !user.organizations.includes(namespaceOrg)) {
    return refused;
  }
  if (!authz) return null;

  const admin =
    (await authz.checkPermission(
      user.id,
      "organization",
      namespaceOrg,
      "admin",
    )) ||
    (await authz.checkPermission(
      user.id,
      "organization",
      namespaceOrg,
      "owner",
    ));
  return admin ? null : refused;
};

/**
 * API tokens REST endpoints.
 *
 * These endpoints manage API tokens for service account authentication.
 * They sit alongside the GraphQL API because token creation requires
 * returning the plaintext token (which shouldn't be stored or exposed via GraphQL).
 */
export const createTokensApi = ({ authz }: { authz?: AuthzCheck } = {}) =>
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

        const user = await resolveUserFromJwt(authToken);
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
    // list user's tokens (without plaintext)
    .get("/", async ({ headers, set }) => {
      const authToken = extractBearerToken(headers.authorization ?? null);
      if (!authToken || authToken.startsWith("mf_")) {
        set.status = 401;
        return { error: "User authentication required" };
      }

      const user = await resolveUserFromJwt(authToken);
      if (!user) {
        set.status = 401;
        return { error: "Invalid or expired JWT" };
      }

      const tokens = await dbPool
        .select({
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
        })
        .from(apiTokenTable)
        .where(eq(apiTokenTable.createdBy, user.id));

      return { tokens };
    })
    // revoke a token
    .delete("/:id", async ({ params, headers, set }) => {
      const authToken = extractBearerToken(headers.authorization ?? null);
      if (!authToken || authToken.startsWith("mf_")) {
        set.status = 401;
        return { error: "User authentication required" };
      }

      const user = await resolveUserFromJwt(authToken);
      if (!user) {
        set.status = 401;
        return { error: "Invalid or expired JWT" };
      }

      const [updated] = await dbPool
        .update(apiTokenTable)
        .set({
          isActive: false,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(apiTokenTable.id, params.id),
            eq(apiTokenTable.createdBy, user.id),
          ),
        )
        .returning({
          id: apiTokenTable.id,
          name: apiTokenTable.name,
          isActive: apiTokenTable.isActive,
        });

      if (!updated) {
        set.status = 404;
        return { error: "Token not found or not owned by user" };
      }

      return { token: updated, message: "Token revoked successfully" };
    });

const tokensApi = createTokensApi();

export default tokensApi;
