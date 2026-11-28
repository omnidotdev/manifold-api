/**
 * @file Identify which configured broker presented an OIDC identity token.
 */

import { decodeJwt } from "jose";

import { verifyOidcToken } from "lib/oidc/verify";

import type { OidcIssuerConfig } from "lib/oidc/verify";
import type { RegistryTokenBroker } from "./config";

/** Verifies a token against an issuer, returning its claims or throwing */
export type VerifyToken = (
  token: string,
  issuer: OidcIssuerConfig,
) => Promise<Record<string, unknown>>;

/**
 * The broker `token` authenticates as, or null.
 *
 * The unverified `iss` claim only routes the token to the brokers that name
 * that issuer. Each candidate's issuer settings (JWKS, audience) then verify
 * the signature and the registered claims, and the verified `sub` must be the
 * broker's subject exactly. Any failure is a null, never an exception
 */
export const authenticateBroker = async (
  token: string,
  brokers: readonly RegistryTokenBroker[],
  verify: VerifyToken = verifyOidcToken,
): Promise<RegistryTokenBroker | null> => {
  let issuer: unknown;
  try {
    issuer = decodeJwt(token).iss;
  } catch {
    return null;
  }
  if (typeof issuer !== "string") return null;

  for (const broker of brokers) {
    if (broker.issuer !== issuer) continue;
    let claims: Record<string, unknown>;
    try {
      claims = await verify(token, {
        issuer: broker.issuer,
        audience: broker.audience,
        jwksUri: broker.jwksUri,
        jwksAuthTokenPath: broker.jwksAuthTokenPath,
      });
    } catch {
      continue;
    }
    if (claims.sub === broker.subject) return broker;
  }
  return null;
};

/** The `createdBy` the broker stamps on every token it mints for `broker` */
export const brokerCreator = (broker: RegistryTokenBroker): string =>
  `broker:${broker.subject}`;
