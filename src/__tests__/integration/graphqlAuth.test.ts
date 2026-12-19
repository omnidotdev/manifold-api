import { afterEach, describe, expect, test } from "bun:test";

import { AUTH_BASE_URL } from "lib/config/env.config";
import { HttpResponse, http } from "msw";
import {
  generateTestToken,
  mswServer,
  TEST_TOKEN,
  TEST_USER_ID,
} from "test/setup/mswServer";
import { makeYogaServer } from "test/util/server";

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

  for (const [name, token] of [
    ["an opaque token", async () => "opaque-token-from-another-product"],
    [
      "an ID token",
      () => generateTestToken({ aud: "manifold-app-client", scope: undefined }),
    ],
  ] as const) {
    test(`refuses ${name} without asking userinfo`, async () => {
      let userinfoCalls = 0;
      mswServer.use(
        http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () => {
          userinfoCalls++;
          return HttpResponse.json({ sub: TEST_USER_ID });
        }),
      );

      const yoga = makeYogaServer({
        headers: { authorization: `Bearer ${await token()}` },
      });

      const res = await yoga.fetch("http://test/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ namespaces { nodes { id } } }" }),
      });

      expect(res.status).toBe(401);
      expect(userinfoCalls).toBe(0);
    });
  }
});
