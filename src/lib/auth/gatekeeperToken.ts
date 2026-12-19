import { isJwtFormat } from "@omnidotdev/providers/auth";
import { QueryClient } from "@tanstack/query-core";
import ms from "ms";

import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAudienceCheckedVerifier,
  parseAudienceMode,
  parseAudiences,
} from "lib/auth/accessToken";
import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
} from "lib/config/env.config";

import type { VerifiedAccessToken } from "@omnidotdev/providers/auth";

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

/** Signature, issuer, audience and access token checks, then userinfo */
const verifier = createAudienceCheckedVerifier({
  authBaseUrl: AUTH_BASE_URL,
  // The same key set this API has always verified against
  jwksUrl: `${AUTH_BASE_URL.replace(/\/+$/, "")}/.well-known/jwks.json`,
  audience: parseAudiences(AUTH_AUDIENCE),
  mode: parseAudienceMode(AUTH_AUDIENCE_MODE),
  queryClient,
});

/**
 * Verify a signed-in user's Gatekeeper access token for GraphQL and the token
 * routes. Only JWTs are accepted: manifold-app, the one caller that sends a
 * person's token, gets a JWT, so an opaque token (issued to another product's
 * client) is refused. A JWT that fails any check never falls back to userinfo
 * @param token - Bearer token (never an `mf_` API token)
 * @throws {AuthenticationError} When the token is refused or cannot be checked
 */
const verifyGatekeeperToken = (token: string): Promise<VerifiedAccessToken> => {
  if (!isJwtFormat(token)) {
    return Promise.reject(
      new AuthenticationError(
        "Only JWT access tokens are accepted",
        ACCESS_TOKEN_ERROR.invalidToken,
      ),
    );
  }

  return verifier(token);
};

export { verifyGatekeeperToken };
