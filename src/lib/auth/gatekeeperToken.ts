import {
  ACCESS_TOKEN_ERROR,
  ACCESS_TOKEN_REFUSAL,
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
 * seconds, so a membership change or a token the identity provider no longer
 * honors takes effect within 30 seconds. They are kept 5 minutes after their
 * last fetch, the verifier's grace for riding out an identity provider outage
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("5m"),
    },
  },
});

/** Verifies a signed-in user's Gatekeeper access token */
type GatekeeperTokenCheck = (token: string) => Promise<VerifiedAccessToken>;

/** Most distinct opaque token clients logged before the warnings stop */
const MAX_WARNED_CLIENTS = 1000;

type GatekeeperTokenCheckConfig = Partial<AccessTokenVerifierConfig> & {
  /**
   * What an opaque token gets. `refuse`: refused in both modes, without
   * asking userinfo (GraphQL, which has always refused them). `policy`:
   * refused in `enforce`; in `log` accepted through userinfo, as the token
   * routes always did, and logged once per client
   */
  opaqueTokens?: "refuse" | "policy";
};

/**
 * Create a Gatekeeper access token check for GraphQL or the token routes:
 * signature, issuer, an audience in `AUTH_AUDIENCE` and a `scope` (so an ID
 * token is refused), then userinfo. In `log` mode (the default while
 * `AUTH_AUDIENCE_MODE` is unset) a JWT refused only by that policy is still
 * accepted and logged. manifold-app, the one caller that sends a person's
 * token, gets a JWT, so an opaque token (issued to another product's client)
 * is refused as `opaqueTokens` says
 * @param config - Opaque token rule, plus verifier config overrides (tests)
 */
const createGatekeeperTokenCheck = ({
  opaqueTokens = "refuse",
  ...overrides
}: GatekeeperTokenCheckConfig = {}): GatekeeperTokenCheck => {
  const mode = overrides.mode ?? accessTokenMode;
  const logger = overrides.logger ?? console;
  const verifier = createAccessTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    jwksUrl: GATEKEEPER_JWKS_URL,
    audience: GATEKEEPER_AUDIENCES,
    // No client ids: opaque tokens are handled by `opaqueTokens` here, which
    // refuses them before the verifier sees one unless `log` mode accepts them.
    // `"any"` keeps the verifier from checking (and logging) the client again
    opaqueClients: "any",
    mode,
    queryClient,
    ...overrides,
  });

  const warnedClients = new Set<string>();

  return async (token) => {
    if (isJwtFormat(token)) return verifier.verify(token);

    if (opaqueTokens === "refuse" || mode === "enforce") {
      throw new AuthenticationError(
        "Only JWT access tokens are accepted",
        ACCESS_TOKEN_ERROR.invalidToken,
      );
    }

    // `log` mode: accepted through userinfo, as before this check
    const verified = await verifier.verify(token);
    const azp = (verified.claims as { azp?: unknown }).azp;
    const client = typeof azp === "string" ? azp : "-";
    if (!warnedClients.has(client) && warnedClients.size < MAX_WARNED_CLIENTS) {
      warnedClients.add(client);
      logger.warn(
        `[auth] ${ACCESS_TOKEN_REFUSAL.opaqueRefused} (log mode, accepted): azp=${client}`,
      );
    }

    return verified;
  };
};

/**
 * Verify a signed-in user's Gatekeeper access token on GraphQL (never an `mf_`
 * API token). Opaque tokens are refused in both modes
 * @throws {AuthenticationError} When the token is refused or cannot be checked
 */
const verifyGatekeeperToken = createGatekeeperTokenCheck();

/**
 * Verify a signed-in user's Gatekeeper access token on the token routes.
 * Opaque tokens are refused in `enforce` and logged in `log`
 * @throws {AuthenticationError} When the token is refused or cannot be checked
 */
const verifyTokenRouteToken = createGatekeeperTokenCheck({
  opaqueTokens: "policy",
});

export type { GatekeeperTokenCheck };
export {
  GATEKEEPER_AUDIENCES,
  GATEKEEPER_JWKS_URL,
  createGatekeeperTokenCheck,
  verifyGatekeeperToken,
  verifyTokenRouteToken,
};
