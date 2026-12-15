import { markTokenUsed, resolveActiveToken } from "lib/auth/activeToken";
import { isPlatformToken } from "lib/auth/platformTokens";

import type { CreatorCheckDeps } from "lib/auth/activeToken";

/**
 * Result of registry token authentication.
 */
export interface RegistryAuthResult {
  namespaceId: string;
  repositoryId: string | null;
  scope: string;
}

/** Strip an optional `Bearer ` prefix so both `mf_...` and `Bearer mf_...` work */
const stripBearer = (header: string): string =>
  header.replace(/^Bearer\s+/i, "").trim();

/**
 * Authenticate a registry request using an `mf_` API token. Accepts the token
 * bare or with a `Bearer ` prefix, matching how CLIs and CI runners send it.
 * The token must still be backed by its creator's role in the namespace's
 * workspace (`resolveActiveToken`), and its scope is what that role allows.
 *
 * @param authHeader - Raw `Authorization` header value
 * @param deps - Creator check overrides (tests)
 * @returns Auth result or null if invalid/missing
 */
export const authenticateRegistryToken = async (
  authHeader: string | null,
  deps?: CreatorCheckDeps,
): Promise<RegistryAuthResult | null> => {
  if (!authHeader) return null;

  const token = await resolveActiveToken(stripBearer(authHeader), deps);
  if (!token) return null;

  // Platform-minted tokens are for the OCI registry only: a Fractal build's
  // push token here would publish any package of its namespace, or (webhooks)
  // act for the platform organization (lib/auth/platformTokens)
  if (isPlatformToken(token.createdBy)) return null;

  markTokenUsed(token.id);

  return {
    namespaceId: token.namespaceId,
    repositoryId: token.repositoryId,
    scope: token.scope,
  };
};

/**
 * Require write permission for a registry operation.
 *
 * @returns Auth result or throws with error detail
 */
export const requireRegistryWrite = async (
  authHeader: string | null,
): Promise<RegistryAuthResult> => {
  const auth = await authenticateRegistryToken(authHeader);

  if (!auth) throw new Error("authentication required");

  if (auth.scope !== "write" && auth.scope !== "admin") {
    throw new Error("insufficient permissions: write scope required");
  }

  return auth;
};
