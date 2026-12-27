/**
 * Omni staff authentication for the federation admin routes.
 *
 * A caller must present a Gatekeeper access token that verifies (JWKS
 * signature, issuer and audience for a JWT, userinfo for every token) and whose
 * subject is on the Omni staff list in Warden (`platform:omni#staff`). Fails
 * closed: with no staff list configured every request is refused, and a staff
 * list that cannot answer admits no one.
 */

import {
  ACCESS_TOKEN_ERROR,
  createAccessTokenVerifier,
} from "@omnidotdev/providers/auth";
import { createStaffGate } from "@omnidotdev/providers/authz";

import {
  GATEKEEPER_AUDIENCES,
  GATEKEEPER_JWKS_URL,
} from "lib/auth/gatekeeperToken";
import {
  AUTHZ_API_URL,
  AUTHZ_SERVICE_KEY,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
} from "lib/config/env.config";

import type { AccessTokenVerifier } from "@omnidotdev/providers/auth";
import type { StaffGate } from "@omnidotdev/providers/authz";

/** What the staff check needs; injectable so it is unit-testable */
export type FederationStaffAuth = {
  /** Verifies a bearer access token and resolves its claims */
  verifier: Pick<AccessTokenVerifier, "verify">;
  /** The Omni staff list, or null when it is not configured */
  staffGate: Pick<StaffGate, "isStaff"> | null;
};

/** Outcome of a staff check: the staff member's id, or a refusal */
type StaffAuthResult =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 403 | 503; error: string };

/**
 * Extract the bearer token from an Authorization header.
 */
const extractBearerToken = (authHeader: string | undefined): string | null => {
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
};

/**
 * Decide whether a request may use the federation admin routes. Never logs the
 * token.
 * @param authHeader - The request's Authorization header
 * @param auth - The token verifier and staff list
 */
export const authorizeFederationStaff = async (
  authHeader: string | undefined,
  { verifier, staffGate }: FederationStaffAuth,
): Promise<StaffAuthResult> => {
  const token = extractBearerToken(authHeader);
  if (!token) {
    return { ok: false, status: 401, error: "Authentication required" };
  }

  // No staff list means no one can be shown to be staff: refuse before
  // spending a userinfo call on the token
  if (!staffGate) {
    return {
      ok: false,
      status: 403,
      error: "Federation administration is not available",
    };
  }

  // Registry API tokens act for a namespace, never for a person, so they can
  // never carry a staff identity
  if (token.startsWith("mf_")) {
    return { ok: false, status: 403, error: "Omni staff access required" };
  }

  let userId: string;
  try {
    ({
      claims: { sub: userId },
    } = await verifier.verify(token));
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err ? err.code : undefined;

    if (code === ACCESS_TOKEN_ERROR.userinfoUnavailable) {
      return {
        ok: false,
        status: 503,
        error: "Authentication is temporarily unavailable",
      };
    }

    return { ok: false, status: 401, error: "Invalid or expired access token" };
  }

  // The subject comes from the verified token, never from request input
  if (!(await staffGate.isStaff({ userId, level: "staff" }))) {
    return { ok: false, status: 403, error: "Omni staff access required" };
  }

  return { ok: true, userId };
};

/**
 * The live staff check: Gatekeeper token verification plus the Warden staff
 * list in enforce mode. The staff gate is built only when Warden is configured,
 * so a missing key disables the routes (see the boot warning in env.config)
 * instead of failing the whole service's boot
 */
export const liveFederationStaffAuth: FederationStaffAuth = {
  // Always enforces. Unlike GraphQL it keeps opaque access tokens (verified
  // through userinfo), bound to `AUTH_CLIENT_IDS` when that is set
  verifier: createAccessTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    // The same key set the GraphQL authentication plugin verifies against
    jwksUrl: GATEKEEPER_JWKS_URL,
    audience: GATEKEEPER_AUDIENCES,
    clientIds: AUTH_CLIENT_IDS,
    // Staff send opaque tokens issued to other clients, and this API has no
    // sign-in client of its own to name (`AUTH_CLIENT_IDS` is unset in
    // production), so with no client ids any client's opaque token is accepted.
    // The explicit `enforce` above would otherwise refuse every one. The
    // caller must still be on the Warden staff list
    opaqueClients: "any",
    mode: "enforce",
  }),
  staffGate:
    AUTHZ_API_URL?.trim() && AUTHZ_SERVICE_KEY?.trim()
      ? createStaffGate({
          gate: "manifold.federation-admin",
          mode: "enforce",
          apiUrl: AUTHZ_API_URL,
          serviceKey: AUTHZ_SERVICE_KEY,
        })
      : null,
};
