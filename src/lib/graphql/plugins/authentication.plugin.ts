import { useGenericAuth } from "@envelop/generic-auth";
import { AuthenticationError } from "@omnidotdev/providers/auth";
import ms from "ms";

import { markTokenUsed, resolveActiveToken } from "lib/auth/activeToken";
import { verifyGatekeeperToken } from "lib/auth/gatekeeperToken";
import { isPlatformToken } from "lib/auth/platformTokens";
import { AUTH_BASE_URL, CLAIMS_NAMESPACE } from "lib/config/env.config";
import { logSafeError } from "lib/logging/logSafeError";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { JWTPayload } from "jose";
import type { GatekeeperTokenCheck } from "lib/auth/gatekeeperToken";
import type {
  ContextObserver,
  GraphQLContext,
  TokenObserver,
} from "lib/graphql/createGraphqlContext";

/**
 * An organization membership entry from the Gatekeeper userinfo response. The
 * shape mirrors the JWT session's `organizations` claim (see
 * `organization.middleware.ts`); only the id is consumed here.
 */
interface OrganizationClaim {
  id: string;
  slug?: string;
  name?: string;
  roles?: string[];
}

interface UserInfoClaims extends JWTPayload {
  sub: string;
  name?: string;
  preferred_username?: string;
  picture?: string;
  email?: string;
  organizations?: Array<OrganizationClaim | string>;
}

/**
 * Extract Gatekeeper organization ids from a userinfo claim, tolerating both
 * the object shape (`{ id, slug, ... }`) and a bare id string. These ids drive
 * the GraphQL org-scope read filter, so a caller only sees private resources
 * belonging to an org it is a member of.
 */
const extractOrgIds = (
  organizations: UserInfoClaims["organizations"],
): string[] => {
  if (!Array.isArray(organizations)) return [];

  return organizations
    .map((org) => (typeof org === "string" ? org : org?.id))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
};

/**
 * Resolve the caller's organization ids from a Gatekeeper userinfo response.
 * Gatekeeper emits membership under the namespaced claim
 * `${CLAIMS_NAMESPACE}/organizations` (so it survives alongside standard OIDC
 * claims), never a bare `organizations` key. Read the namespaced claim first,
 * then fall back to a bare `organizations` for self-host IdPs or callers whose
 * observer was built directly (e.g. the local namespace-owner path).
 */
export const orgIdsFromClaims = (claims: Record<string, unknown>): string[] => {
  const namespaced = claims[`${CLAIMS_NAMESPACE}/organizations`];
  const bare = (claims as UserInfoClaims).organizations;

  const ids = extractOrgIds(
    (Array.isArray(namespaced)
      ? namespaced
      : bare) as UserInfoClaims["organizations"],
  );

  return ids;
};

/**
 * Validate token claims.
 */
const validateClaims = (claims: JWTPayload): void => {
  const now = Math.floor(Date.now() / 1000);

  // validate `exp`
  if (claims.exp !== undefined && claims.exp < now)
    throw new AuthenticationError("Token has expired", "TOKEN_EXPIRED");

  // validate `iat` (reject tokens issued in the future with clock skew allowance)
  if (claims.iat !== undefined && claims.iat > now + ms("1m"))
    throw new AuthenticationError(
      "Token issued in the future",
      "INVALID_TOKEN_IAT",
    );

  // validate issuer
  if (AUTH_BASE_URL && claims.iss !== undefined && claims.iss !== AUTH_BASE_URL)
    throw new AuthenticationError(
      "Token issuer mismatch",
      "INVALID_TOKEN_ISSUER",
    );
};

/**
 * Resolve user from API token. The token must still be backed by its creator's
 * role in the namespace's workspace (`resolveActiveToken`), and its scope is
 * what that role allows.
 *
 * @param token - Plaintext token from Authorization header
 * @returns Token observer or null if invalid
 */
const resolveFromApiToken = async (
  token: string,
): Promise<TokenObserver | null> => {
  const tokenRecord = await resolveActiveToken(token);
  if (!tokenRecord) return null;

  // A platform-minted registry token (a Fractal build's push token, a
  // project's pull token, a scan token) acts for its namespace's organization
  // here, the platform's own, and its holder is a tenant build: refuse it
  if (isPlatformToken(tokenRecord.createdBy)) return null;

  markTokenUsed(tokenRecord.id);

  // A token's visibility org is its namespace's org, so a token reads the same
  // tenant data the org's members can (its finer scope is still enforced by the
  // scope-enforcement plugin)
  return {
    id: `token:${tokenRecord.id}`,
    name: tokenRecord.name,
    organizations: tokenRecord.organizationId
      ? [tokenRecord.organizationId]
      : [],
    isApiToken: true,
    tokenId: tokenRecord.id,
    tokenName: tokenRecord.name,
    scope: tokenRecord.scope,
    namespaceId: tokenRecord.namespaceId,
    repositoryId: tokenRecord.repositoryId,
  };
};

/**
 * Validate user session and resolve user if successful.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const createResolveUser =
  (
    verifyToken: GatekeeperTokenCheck,
  ): ResolveUserFn<ContextObserver, GraphQLContext> =>
  async (ctx) => {
    try {
      const accessToken = ctx.request.headers
        .get("authorization")
        ?.split("Bearer ")[1];

      if (!accessToken) {
        if (process.env.PROTECT_ROUTES !== "true") return null;

        throw new AuthenticationError(
          "Invalid or missing access token",
          "MISSING_TOKEN",
        );
      }

      // check if this is an API token (starts with mf_)
      if (accessToken.startsWith("mf_")) {
        const tokenObserver = await resolveFromApiToken(accessToken);
        if (!tokenObserver) {
          throw new AuthenticationError(
            "Invalid or expired API token",
            "INVALID_API_TOKEN",
          );
        }
        return tokenObserver;
      }

      // Verify the Gatekeeper access token (signature, issuer, an audience this
      // API accepts, access token not ID token) and read the full claims (org
      // membership, profile) from userinfo, rechecked every 30 seconds
      const { claims, jwt } = await verifyToken(accessToken);

      // Opaque tokens are refused above, so a verified token always has a payload
      if (!jwt) {
        throw new AuthenticationError(
          "Only JWT access tokens are accepted",
          "INVALID_TOKEN",
        );
      }

      // validate time-based claims from verified payload
      validateClaims(jwt);

      // return observer from claims (no local user table)
      return {
        id: claims.sub,
        name: claims.name ?? claims.preferred_username,
        email: claims.email,
        organizations: orgIdsFromClaims(claims),
      };
    } catch (err) {
      if (err instanceof AuthenticationError) {
        console.error(`[Auth] ${err.code}: ${err.message}`);
      } else {
        console.error("[Auth] Unexpected error:", logSafeError(err));
      }

      return null;
    }
  };

/**
 * Create authentication plugin.
 * Factory function to ensure mode is evaluated at runtime, not module load time.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const createAuthenticationPlugin = (
  verifyToken: GatekeeperTokenCheck = verifyGatekeeperToken,
) =>
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: createResolveUser(verifyToken),
    mode:
      process.env.PROTECT_ROUTES === "true" ? "protect-all" : "resolve-only",
  });

export default createAuthenticationPlugin;
