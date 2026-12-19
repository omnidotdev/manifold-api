import { afterEach, describe, expect, test } from "bun:test";

import { resolveAccessTokenMode } from "@omnidotdev/providers/auth";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { HttpResponse, http } from "msw";
import {
  generateTestToken,
  mswServer,
  TEST_TOKEN,
  TEST_USER_ID,
} from "test/setup/mswServer";
import { makeYogaServer } from "test/util/server";
import { FOREIGN_AUDIENCES, makeTokenCheck } from "test/util/tokenCheck";

import type { GatekeeperTokenCheck } from "lib/auth/gatekeeperToken";

afterEach(() => {
  mswServer.resetHandlers();
});

describe("GraphQL auth via useAuth", () => {
  test("throws error if user is not authenticated", async () => {
    const yoga = makeYogaServer();

    const query = /* GraphQL */ `
      {
        namespaces {
          nodes {
            id
          }
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    expect(res.status).toBe(401);

    const json = await res.json();

    expect(json.errors).toBeDefined();
    expect(json.errors[0].message).toBe("Unauthorized field or type");
  });

  test("inserts or updates user on first authenticated request", async () => {
    const yoga = makeYogaServer({
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });

    const query = /* GraphQL */ `
      {
        namespaces {
          nodes {
            id
          }
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    const json = await res.json();

    expect(json.errors).toBeUndefined();
  });

});


/** Run a GraphQL query with a bearer token through the given token check */
const query = (token: string, verifyToken?: GatekeeperTokenCheck) =>
  makeYogaServer({
    headers: { authorization: `Bearer ${token}` },
    verifyToken,
  }).fetch("http://test/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "{ namespaces { nodes { id } } }" }),
  });

/** Count userinfo calls, answering for the test user */
const countUserinfo = () => {
  const counter = { calls: 0 };
  mswServer.use(
    http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () => {
      counter.calls++;
      return HttpResponse.json({ sub: TEST_USER_ID });
    }),
  );
  return counter;
};

describe("GraphQL access token audience", () => {
  test("accepts manifold-app's billing JWT and this API's own JWT in enforce mode", async () => {
    const { verifyToken, warnings } = makeTokenCheck("enforce");
    const ownToken = await generateTestToken({
      aud: ["https://api.manifold.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
    });

    for (const token of [TEST_TOKEN, ownToken]) {
      const res = await query(token, verifyToken);
      expect(res.status).toBe(200);
      expect((await res.json()).errors).toBeUndefined();
    }
    expect(warnings).toEqual([]);
  });

  for (const audience of FOREIGN_AUDIENCES) {
    test(`accepts a JWT for ${audience} with a warning in log mode, refuses it in enforce`, async () => {
      const token = await generateTestToken({
        aud: [audience, `${AUTH_BASE_URL}/oauth2/userinfo`],
        azp: "another-client",
      });

      const log = makeTokenCheck("log");
      const accepted = await query(token, log.verifyToken);
      expect(accepted.status).toBe(200);
      expect((await accepted.json()).errors).toBeUndefined();
      expect(log.warnings).toHaveLength(1);
      expect(log.warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(log.warnings[0]).toContain(audience);

      const userinfo = countUserinfo();
      const enforce = makeTokenCheck("enforce");
      expect((await query(token, enforce.verifyToken)).status).toBe(401);
      expect(userinfo.calls).toBe(0);
    });
  }

  for (const mode of ["log", "enforce"] as const) {
    test(`refuses an opaque token without asking userinfo in ${mode} mode`, async () => {
      const userinfo = countUserinfo();
      const { verifyToken } = makeTokenCheck(mode);

      expect(
        (await query("opaque-token-from-another-product", verifyToken)).status,
      ).toBe(401);
      expect(userinfo.calls).toBe(0);
    });
  }

  test("refuses a JWT not signed with EdDSA in log mode without asking userinfo", async () => {
    const userinfo = countUserinfo();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/.well-known/jwks.json`, () =>
        HttpResponse.json({
          keys: [{ ...jwk, kid: "rsa-key", alg: "RS256", use: "sig" }],
        }),
      ),
    );
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      sub: TEST_USER_ID,
      aud: ["https://api.manifold.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
      scope: "openid profile email",
    })
      .setProtectedHeader({ alg: "RS256", kid: "rsa-key" })
      .setIssuer(AUTH_BASE_URL)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
    const { verifyToken } = makeTokenCheck("log");

    expect((await query(token, verifyToken)).status).toBe(401);
    expect(userinfo.calls).toBe(0);
  });

  test("refuses an ID token in enforce mode without asking userinfo", async () => {
    const userinfo = countUserinfo();
    const idToken = await generateTestToken({
      aud: "manifold-app-client",
      scope: undefined,
    });
    const { verifyToken } = makeTokenCheck("enforce");

    expect((await query(idToken, verifyToken)).status).toBe(401);
    expect(userinfo.calls).toBe(0);
  });

  test("runs in log mode when AUTH_AUDIENCE_MODE is unset", async () => {
    expect(process.env.AUTH_AUDIENCE_MODE).toBeUndefined();
    expect(resolveAccessTokenMode(undefined)).toBe("log");

    // The plugin as the API builds it accepts another API's JWT
    const token = await generateTestToken({
      aud: ["https://api.keystone.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
    });
    const res = await query(token);

    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBeUndefined();
  });

  test("leaves the request signed out while userinfo is down", async () => {
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    );
    const token = await generateTestToken({ jti: crypto.randomUUID() });
    const { verifyToken } = makeTokenCheck("enforce");

    expect((await query(token, verifyToken)).status).toBe(401);
  });
});
