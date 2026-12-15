import { markTokenUsed, resolveActiveToken } from "lib/auth/activeToken";
import { isPlatformToken } from "lib/auth/platformTokens";

import type { CreatorCheckDeps } from "lib/auth/activeToken";

/**
 * Result of token authentication.
 */
export interface CargoAuthResult {
  namespaceId: string;
  repositoryId: string | null;
  scope: string;
}

/**
 * Authenticate a Cargo request using an `mf_` API token. The token must still
 * be backed by its creator's role in the namespace's workspace
 * (`resolveActiveToken`), and its scope is what that role allows.
 *
 * @param authHeader - Raw `Authorization` header value
 * @param deps - Creator check overrides (tests)
 * @returns Auth result or null if invalid/missing
 */
export const authenticateCargoToken = async (
  authHeader: string | null,
  deps?: CreatorCheckDeps,
): Promise<CargoAuthResult | null> => {
  if (!authHeader) return null;

  // Cargo sends "Authorization: <token>" (no Bearer prefix)
  const token = await resolveActiveToken(authHeader.trim(), deps);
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
 * Require write permission for a Cargo operation.
 *
 * @returns Auth result or throws with error detail
 */
export const requireCargoWrite = async (
  authHeader: string | null,
): Promise<CargoAuthResult> => {
  const auth = await authenticateCargoToken(authHeader);

  if (!auth) {
    throw new Error("authentication required");
  }

  if (auth.scope !== "write" && auth.scope !== "admin") {
    throw new Error("insufficient permissions: write scope required");
  }

  return auth;
};
