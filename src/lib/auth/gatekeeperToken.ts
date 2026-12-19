import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  isJwtFormat,
  resolveAccessTokenMode,
} from "@omnidotdev/providers/auth";
import { QueryClient } from "@tanstack/query-core";
import ms from "ms";

import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
} from "lib/config/env.config";

import type {
  AccessTokenVerifierConfig,
  VerifiedAccessToken,
} from "@omnidotdev/providers/auth";

/** Audiences a Gatekeeper JWT access token must name one of (`AUTH_AUDIENCE`) */
const GATEKEEPER_AUDIENCES = AUTH_AUDIENCE.split(",").map((value) =>
  value.trim(),
);

/** The key set this API has always verified against */
const GATEKEEPER_JWKS_URL = `${AUTH_BASE_URL.replace(/\/+$/, "")}/.well-known/jwks.json`;

/** Rollout mode, resolved once so an unset value warns once */
const accessTokenMode = resolveAccessTokenMode(AUTH_AUDIENCE_MODE);

/**
 * Userinfo claims (organization membership) are cached per token for 30
 * seconds and dropped a minute after their last fetch, so a membership change
 * or a token the identity provider no longer honors takes effect within 30
 * seconds
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("1m"),
    },
  },
});

/** Verifies a signed-in user's Gatekeeper access token */
type GatekeeperTokenCheck = (token: string) => Promise<VerifiedAccessToken>;

/**
 * Create the Gatekeeper access token check for GraphQL and the token routes:
 * signature, issuer, an audience in `AUTH_AUDIENCE` and a `scope` (so an ID
 * token is refused), then userinfo. In `log` mode (the default while
 * `AUTH_AUDIENCE_MODE` is unset) a JWT refused only by that policy is still
 * accepted and logged. Only JWTs are accepted, in both modes: manifold-app,
 * the one caller that sends a person's token, gets a JWT, so an opaque token
 * (issued to another product's client) is refused without asking userinfo
 * @param overrides - Verifier config overrides (tests)
 */
const createGatekeeperTokenCheck = (
  overrides: Partial<AccessTokenVerifierConfig> = {},
): GatekeeperTokenCheck => {
  const verifier = createAccessTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    jwksUrl: GATEKEEPER_JWKS_URL,
    audience: GATEKEEPER_AUDIENCES,
    // No client ids: an opaque token never reaches the verifier here
    mode: accessTokenMode,
    queryClient,
    ...overrides,
  });

  return async (token) => {
    if (!isJwtFormat(token)) {
      throw new AuthenticationError(
        "Only JWT access tokens are accepted",
        ACCESS_TOKEN_ERROR.invalidToken,
      );
    }

    return verifier.verify(token);
  };
};

/**
 * Verify a signed-in user's Gatekeeper access token (never an `mf_` API token)
 * @throws {AuthenticationError} When the token is refused or cannot be checked
 */
const verifyGatekeeperToken = createGatekeeperTokenCheck();

export type { GatekeeperTokenCheck };
export {
  GATEKEEPER_AUDIENCES,
  GATEKEEPER_JWKS_URL,
  createGatekeeperTokenCheck,
  verifyGatekeeperToken,
};
