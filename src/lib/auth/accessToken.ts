/**
 * Gatekeeper access token check for this API.
 *
 * A JWT access token must carry a valid signature and issuer, a `scope` claim
 * (so an ID token is refused) and an audience this API accepts, so a token
 * minted for another Omni API or for a third-party app the user approved for
 * another product is refused. Opaque access tokens are checked by userinfo.
 * Every token's claims come from userinfo, cached for 30 seconds, with a short
 * grace while the identity provider cannot answer.
 *
 * Rollout: in `log` mode a JWT refused only for its audience is still accepted
 * when it is otherwise valid, and a warning names its `aud` and `azp` (never
 * the token), so mismatches show up in the logs before `enforce` refuses them
 */

import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  createAuthQueryClient,
  isJwtFormat,
} from "@omnidotdev/providers/auth";
import { createRemoteJWKSet, decodeJwt } from "jose";

import type {
  AccessTokenVerifierConfig,
  VerifiedAccessToken,
} from "@omnidotdev/providers/auth";
import type { JWTVerifyGetKey } from "jose";

/** How a JWT for another audience is treated */
type AudienceMode = "log" | "enforce";

type AudienceCheckedVerifierConfig = Pick<
  AccessTokenVerifierConfig,
  "authBaseUrl" | "queryClient" | "jwks" | "jwksUrl" | "fetch"
> & {
  /** Audiences a JWT access token must name one of */
  audience: readonly string[];
  /** `log` accepts a foreign-audience JWT with a warning, `enforce` refuses it */
  mode: AudienceMode;
  /** Logger for the `log` mode warning (defaults to `console.warn`) */
  warn?: (message: string) => void;
};

/**
 * Parse a comma-separated audience list, dropping blanks
 * @param value - Raw env value
 */
const parseAudiences = (value: string): string[] =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

/**
 * Parse the audience rollout mode. Anything but `enforce` is `log`, the safe
 * default while the expected audiences are confirmed in the logs
 * @param value - Raw env value
 */
const parseAudienceMode = (value: string | undefined): AudienceMode => {
  const mode = value?.trim().toLowerCase();
  if (mode === "enforce") return "enforce";
  if (mode && mode !== "log") {
    console.warn(
      `AUTH_AUDIENCE_MODE "${mode}" is not log or enforce, using log`,
    );
  }
  return "log";
};

/** The token's `aud` as a list of strings */
const tokenAudiences = (token: string): string[] => {
  const { aud } = decodeJwt(token);
  return (Array.isArray(aud) ? aud : [aud]).filter(
    (value): value is string => typeof value === "string",
  );
};

/**
 * Create the access token check for this API
 * @param config - Identity provider, accepted audiences and rollout mode
 * @returns A function resolving a bearer token to its verified claims
 * @throws {AuthenticationError} With an `ACCESS_TOKEN_ERROR` code when the token is refused or cannot be checked
 */
const createAudienceCheckedVerifier = (
  config: AudienceCheckedVerifierConfig,
): ((token: string) => Promise<VerifiedAccessToken>) => {
  const baseUrl = config.authBaseUrl.replace(/\/+$/, "");
  const warn = config.warn ?? console.warn;

  // One key set for both checks, fetched on first use
  let remoteJwks: JWTVerifyGetKey | undefined;
  const jwks: JWTVerifyGetKey =
    config.jwks ??
    ((header, input) => {
      remoteJwks ??= createRemoteJWKSet(
        new URL(config.jwksUrl ?? `${baseUrl}/jwks`),
      );
      return remoteJwks(header, input);
    });

  const shared = {
    authBaseUrl: baseUrl,
    jwks,
    // Shared by both checks, so a token's claims are fetched once
    queryClient: config.queryClient ?? createAuthQueryClient(),
    fetch: config.fetch,
  };

  const verifier = createAccessTokenVerifier({
    ...shared,
    audience: config.audience,
  });

  return async (token) => {
    try {
      return await verifier.verify(token);
    } catch (err) {
      const foreignAudience =
        config.mode === "log" &&
        err instanceof AuthenticationError &&
        err.code === ACCESS_TOKEN_ERROR.invalidAudience &&
        isJwtFormat(token);

      if (!foreignAudience) throw err;

      let audience: string[];
      try {
        audience = tokenAudiences(token);
      } catch {
        throw err;
      }

      // The same checks with the token's own audience: signature, issuer,
      // access token (not an ID token) and userinfo all still apply
      const result = await createAccessTokenVerifier({
        ...shared,
        audience,
      }).verify(token);

      const azp = result.jwt?.azp;
      warn(
        `[Auth] Accepted a JWT for another audience (AUTH_AUDIENCE_MODE=log): aud=${JSON.stringify(audience)} azp=${typeof azp === "string" ? azp : "none"}`,
      );

      return result;
    }
  };
};

export type { AudienceMode };
export {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAudienceCheckedVerifier,
  parseAudienceMode,
  parseAudiences,
};
