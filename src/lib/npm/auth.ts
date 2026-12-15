import { markTokenUsed, resolveActiveToken } from "lib/auth/activeToken";
import { isPlatformToken } from "lib/auth/platformTokens";

import type { CreatorCheckDeps } from "lib/auth/activeToken";

interface NpmAuthResult {
  namespaceId: string;
  scope: string;
}

/**
 * Authenticate `Authorization: Bearer mf_…`; returns null if invalid. The
 * token must still be backed by its creator's role in the namespace's
 * workspace (`resolveActiveToken`), and its scope is what that role allows
 */
export const authenticateNpmToken = async (
  authHeader: string | null,
  deps?: CreatorCheckDeps,
): Promise<NpmAuthResult | null> => {
  if (!authHeader) return null;
  const token = await resolveActiveToken(
    authHeader.replace(/^Bearer\s+/i, "").trim(),
    deps,
  );
  if (!token) return null;

  // Platform-minted tokens are for the OCI registry only: a Fractal build's
  // push token here would publish any package of its namespace, or (webhooks)
  // act for the platform organization (lib/auth/platformTokens)
  if (isPlatformToken(token.createdBy)) return null;
  markTokenUsed(token.id);
  return { namespaceId: token.namespaceId, scope: token.scope };
};

/** Require write scope; throws on failure. */
export const requireNpmWrite = async (
  authHeader: string | null,
): Promise<NpmAuthResult> => {
  const auth = await authenticateNpmToken(authHeader);
  if (!auth) throw new Error("authentication required");
  if (auth.scope !== "write" && auth.scope !== "admin") {
    throw new Error("insufficient permissions: write scope required");
  }
  return auth;
};
