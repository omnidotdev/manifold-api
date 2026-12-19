import { beforeAll, describe, expect, it } from "bun:test";

import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAudienceCheckedVerifier,
  parseAudienceMode,
  parseAudiences,
} from "./accessToken";

import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { AudienceMode } from "./accessToken";

const ISSUER = "https://identity.example.dev";
const USERINFO = `${ISSUER}/oauth2/userinfo`;
const OWN = "https://api.manifold.omni.dev";
const BILLING = "https://api.billing.omni.dev";
const MANIFOLD_APP_CLIENT = "manifold-app-client";

let privateKey: CryptoKey;
let jwks: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
  jwks = createLocalJWKSet({ keys: [jwk] });
});

/** Sign a token the way Gatekeeper does */
const sign = (payload: JWTPayload): Promise<string> =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);

/** A Gatekeeper JWT access token minted for `resource` */
const accessToken = (resource: string | null, overrides: JWTPayload = {}) =>
  sign({
    iss: ISSUER,
    sub: "user-1",
    aud: resource ? [resource, USERINFO] : [USERINFO],
    azp: MANIFOLD_APP_CLIENT,
    scope: "openid profile email",
    ...overrides,
  });

type Userinfo = { status: number } | "network-error";

/** Fake userinfo endpoint that records the tokens it was asked about */
const fakeUserinfo = (respond: () => Userinfo = () => ({ status: 200 })) => {
  const calls: string[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push(String(headers.Authorization).replace("Bearer ", ""));
    const result = respond();
    if (result === "network-error") throw new TypeError("fetch failed");
    return new Response(
      JSON.stringify(result.status === 200 ? { sub: "user-1" } : {}),
      { status: result.status },
    );
  }) as typeof fetch;

  return { calls, fetchFn };
};

/** The verifier as this API configures it, in the given mode */
const setup = (mode: AudienceMode, respond?: () => Userinfo) => {
  const userinfo = fakeUserinfo(respond);
  const warnings: string[] = [];
  const verify = createAudienceCheckedVerifier({
    authBaseUrl: ISSUER,
    audience: [OWN, BILLING],
    mode,
    jwks,
    fetch: userinfo.fetchFn,
    warn: (message) => warnings.push(message),
  });

  return { verify, calls: userinfo.calls, warnings };
};

/** The refusal code `promise` rejects with */
const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AuthenticationError);
    return (err as AuthenticationError).code;
  }
  throw new Error("expected the token to be refused");
};

describe("createAudienceCheckedVerifier", () => {
  for (const mode of ["log", "enforce"] as const) {
    describe(`${mode} mode`, () => {
      it("accepts a JWT minted for this API", async () => {
        const { verify, calls, warnings } = setup(mode);
        const token = await accessToken(OWN);

        const { claims, jwt } = await verify(token);

        expect(claims.sub).toBe("user-1");
        expect(jwt?.sub).toBe("user-1");
        expect(calls).toEqual([token]);
        expect(warnings).toEqual([]);
      });

      it("accepts manifold-app's billing JWT", async () => {
        const { verify, warnings } = setup(mode);

        const { claims } = await verify(await accessToken(BILLING));

        expect(claims.sub).toBe("user-1");
        expect(warnings).toEqual([]);
      });

      it("accepts an opaque token through userinfo", async () => {
        const { verify, calls } = setup(mode);

        const { claims, jwt } = await verify("opaque-token");

        expect(claims.sub).toBe("user-1");
        expect(jwt).toBeNull();
        expect(calls).toEqual(["opaque-token"]);
      });

      it("refuses an ID token", async () => {
        const { verify, calls } = setup(mode);
        const idToken = await sign({
          iss: ISSUER,
          sub: "user-1",
          aud: MANIFOLD_APP_CLIENT,
          nonce: "n",
        });

        // Enforce refuses its audience; log mode retries with the token's own
        // audience and then refuses it for carrying no scope
        expect(await refusal(verify(idToken))).toBe(
          mode === "enforce"
            ? ACCESS_TOKEN_ERROR.invalidAudience
            : ACCESS_TOKEN_ERROR.notAccessToken,
        );
        expect(calls).toEqual([]);
      });

      it("refuses a JWT with a bad signature without asking userinfo", async () => {
        const { verify, calls } = setup(mode);
        const other = await generateKeyPair("RS256");
        const forged = await new SignJWT({
          iss: ISSUER,
          sub: "user-1",
          aud: [OWN, USERINFO],
          scope: "openid",
        })
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setExpirationTime("10m")
          .sign(other.privateKey);

        expect(await refusal(verify(forged))).toBe(
          ACCESS_TOKEN_ERROR.invalidToken,
        );
        expect(calls).toEqual([]);
      });

      it("refuses a token userinfo refuses", async () => {
        const { verify } = setup(mode, () => ({ status: 401 }));

        expect(await refusal(verify("revoked-opaque"))).toBe(
          ACCESS_TOKEN_ERROR.userinfoRejected,
        );
      });

      it("reports a userinfo outage as unavailable, not a refusal", async () => {
        const { verify } = setup(mode, () => "network-error");

        expect(await refusal(verify(await accessToken(OWN)))).toBe(
          ACCESS_TOKEN_ERROR.userinfoUnavailable,
        );
      });
    });
  }

  describe("enforce mode", () => {
    for (const [name, resource] of [
      ["another API's JWT", "https://api.keystone.omni.dev"],
      ["an MCP server's JWT", "https://mcp.runa.omni.dev/"],
      ["a userinfo-only JWT", null],
    ] as const) {
      it(`refuses ${name} without asking userinfo`, async () => {
        const { verify, calls, warnings } = setup("enforce");

        expect(await refusal(verify(await accessToken(resource)))).toBe(
          ACCESS_TOKEN_ERROR.invalidAudience,
        );
        expect(calls).toEqual([]);
        expect(warnings).toEqual([]);
      });
    }
  });

  describe("log mode", () => {
    it("accepts another API's JWT and logs its aud and azp, never the token", async () => {
      const { verify, calls, warnings } = setup("log");
      const token = await accessToken("https://api.keystone.omni.dev", {
        azp: "keystone-client",
      });

      const { claims } = await verify(token);

      expect(claims.sub).toBe("user-1");
      expect(calls).toEqual([token]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("https://api.keystone.omni.dev");
      expect(warnings[0]).toContain("keystone-client");
      expect(warnings[0]).not.toContain(token);
    });

    it("still refuses a foreign-audience JWT userinfo refuses", async () => {
      const { verify, warnings } = setup("log", () => ({ status: 401 }));

      expect(
        await refusal(verify(await accessToken("https://mcp.runa.omni.dev/"))),
      ).toBe(ACCESS_TOKEN_ERROR.userinfoRejected);
      expect(warnings).toEqual([]);
    });
  });
});

describe("parseAudiences", () => {
  it("splits a comma-separated list and drops blanks", () => {
    expect(parseAudiences(` ${OWN}, ,${BILLING} `)).toEqual([OWN, BILLING]);
  });
});

describe("parseAudienceMode", () => {
  it("defaults to log and accepts enforce", () => {
    expect(parseAudienceMode(undefined)).toBe("log");
    expect(parseAudienceMode("log")).toBe("log");
    expect(parseAudienceMode(" Enforce ")).toBe("enforce");
    expect(parseAudienceMode("strict")).toBe("log");
  });
});
