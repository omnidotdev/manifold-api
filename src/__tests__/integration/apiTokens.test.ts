import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { HttpResponse, http } from "msw";

import { authorizeTokenMint, createTokensApi } from "lib/api/tokens";
import { generateApiToken } from "lib/auth/token";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { apiTokenTable } from "lib/db/schema";
import { namespaceFactory, repositoryFactory } from "test/factories";
import {
  generateTestToken,
  mswServer,
  TEST_USER_ID,
  userInfoHandlerWithOrgs,
} from "test/setup/mswServer";
import { FOREIGN_AUDIENCES, makeTokenCheck } from "test/util/tokenCheck";

import type { GatekeeperTokenCheck } from "lib/auth/gatekeeperToken";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const getDb = () => globalThis.__TEST_DATABASE__.db;

// A fresh access token per test: a token's userinfo claims are cached for 30
// seconds, so each test's organizations must not come from another test's
let userToken: string;
beforeEach(async () => {
  userToken = await generateTestToken({ jti: crypto.randomUUID() });
});

/** An authz provider answering every role check with `answer` */
const authzAnswering = (answer: boolean) => ({
  checkPermission: async () => answer,
});

const mint = (
  app: ReturnType<typeof createTokensApi>,
  body: Record<string, unknown>,
) =>
  app.handle(
    new Request("http://localhost/api/tokens", {
      method: "POST",
      headers: {
        authorization: `Bearer ${userToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "ci", scope: "write", ...body }),
    }),
  );

const tokenCount = async () =>
  (await getDb().select().from(apiTokenTable)).length;

describe("POST /api/tokens authorization", () => {
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE api_token, repository, namespace CASCADE`,
    );
  });

  afterEach(() => {
    mswServer.resetHandlers();
  });

  test("mints a token for a namespace of the caller's workspace", async () => {
    const ns = await namespaceFactory.create(getDb(), {
      name: "own",
      organizationId: ORG_A,
    });
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const response = await mint(createTokensApi(), { namespaceId: ns.id });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      token: { namespaceId: string };
      plaintextToken: string;
    };
    expect(body.token.namespaceId).toBe(ns.id);
    expect(body.plaintextToken).toStartWith("mf_");
  });

  test("refuses a namespace of another workspace and stores nothing", async () => {
    const ns = await namespaceFactory.create(getDb(), {
      name: "theirs",
      organizationId: ORG_B,
    });
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const response = await mint(createTokensApi(), {
      namespaceId: ns.id,
      scope: "admin",
    });

    expect(response.status).toBe(403);
    expect(await tokenCount()).toBe(0);
  });

  test("refuses a namespace that belongs to no workspace", async () => {
    const ns = await namespaceFactory.create(getDb(), { name: "orphan" });
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const response = await mint(createTokensApi(), { namespaceId: ns.id });

    expect(response.status).toBe(403);
    expect(await tokenCount()).toBe(0);
  });

  test("answers 404 for a namespace that does not exist", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const response = await mint(createTokensApi(), {
      namespaceId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
    });

    expect(response.status).toBe(404);
  });

  test("refuses a repository scope from another namespace", async () => {
    const own = await namespaceFactory.create(getDb(), {
      name: "own",
      organizationId: ORG_A,
    });
    const other = await namespaceFactory.create(getDb(), {
      name: "other",
      organizationId: ORG_B,
    });
    const foreignRepo = await repositoryFactory.create(getDb(), {
      namespaceId: other.id,
      name: "app",
    });
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const response = await mint(createTokensApi(), {
      namespaceId: own.id,
      repositoryId: foreignRepo.id,
    });

    expect(response.status).toBe(400);
    expect(await tokenCount()).toBe(0);
  });

  test("a member who is not an admin or owner is refused when authz is configured", async () => {
    const ns = await namespaceFactory.create(getDb(), {
      name: "own",
      organizationId: ORG_A,
    });
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const refused = await mint(
      createTokensApi({ authz: authzAnswering(false) }),
      { namespaceId: ns.id },
    );
    expect(refused.status).toBe(403);

    const allowed = await mint(
      createTokensApi({ authz: authzAnswering(true) }),
      { namespaceId: ns.id },
    );
    expect(allowed.status).toBe(200);
  });
});

describe("/api/tokens access token audience", () => {
  let userinfoCalls = 0;

  beforeEach(() => {
    userinfoCalls = 0;
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () => {
        userinfoCalls++;
        return HttpResponse.json({ sub: TEST_USER_ID });
      }),
    );
  });

  afterEach(() => {
    mswServer.resetHandlers();
  });

  const list = (token: string, verifyToken?: GatekeeperTokenCheck) =>
    createTokensApi({ verifyToken }).handle(
      new Request("http://localhost/api/tokens", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );

  test("accepts manifold-app's JWT", async () => {
    expect((await list(userToken)).status).toBe(200);
    expect(userinfoCalls).toBe(1);
  });

  test("accepts a JWT minted for this API", async () => {
    const token = await generateTestToken({
      jti: crypto.randomUUID(),
      aud: ["https://api.manifold.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
    });

    expect((await list(token)).status).toBe(200);
  });

  test("accepts an opaque token through userinfo with a warning in log mode", async () => {
    const { verifyToken, warnings } = makeTokenCheck("log", "policy");

    expect(
      (await list("opaque-token-from-another-product", verifyToken)).status,
    ).toBe(200);
    expect(userinfoCalls).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("OPAQUE_TOKEN_REFUSED");
  });

  test("runs in log mode when AUTH_AUDIENCE_MODE is unset", async () => {
    expect(process.env.AUTH_AUDIENCE_MODE).toBeUndefined();

    // The routes as the API builds them accept an opaque token, as before
    expect((await list("opaque-token-default-routes")).status).toBe(200);
  });

  test("refuses an ID token in enforce mode without asking userinfo", async () => {
    const idToken = await generateTestToken({
      jti: crypto.randomUUID(),
      aud: "manifold-app-client",
      scope: undefined,
    });

    const { verifyToken } = makeTokenCheck("enforce");

    expect((await list(idToken, verifyToken)).status).toBe(401);
    expect(userinfoCalls).toBe(0);
  });

  test("refuses an opaque token in enforce mode without asking userinfo", async () => {
    const { verifyToken } = makeTokenCheck("enforce", "policy");

    expect(
      (await list("opaque-token-from-another-product", verifyToken)).status,
    ).toBe(401);
    expect(userinfoCalls).toBe(0);
  });

  for (const audience of FOREIGN_AUDIENCES) {
    test(`accepts a JWT for ${audience} with a warning in log mode, refuses it in enforce`, async () => {
      const token = await generateTestToken({
        jti: crypto.randomUUID(),
        aud: [audience, `${AUTH_BASE_URL}/oauth2/userinfo`],
        azp: "another-client",
      });

      const log = makeTokenCheck("log");
      expect((await list(token, log.verifyToken)).status).toBe(200);
      expect(log.warnings).toHaveLength(1);
      expect(log.warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(log.warnings[0]).toContain(audience);

      const calls = userinfoCalls;
      expect(
        (await list(token, makeTokenCheck("enforce").verifyToken)).status,
      ).toBe(401);
      expect(userinfoCalls).toBe(calls);
    });
  }

  test("accepts manifold-app's JWT in enforce mode", async () => {
    const { verifyToken, warnings } = makeTokenCheck("enforce");

    expect((await list(userToken, verifyToken)).status).toBe(200);
    expect(warnings).toEqual([]);
  });

  test("answers 401 while userinfo is down", async () => {
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    );

    const { verifyToken } = makeTokenCheck("enforce");

    expect((await list(userToken, verifyToken)).status).toBe(401);
  });
});

describe("authorizeTokenMint", () => {
  const user = { id: TEST_USER_ID, organizations: [ORG_A] };

  test("an ungated instance skips the workspace checks", async () => {
    expect(
      await authorizeTokenMint(user, null, {
        authz: authzAnswering(false),
        enforce: false,
      }),
    ).toBeNull();
  });

  test("membership is enough without an authz provider", async () => {
    expect(
      await authorizeTokenMint(user, ORG_A, {
        authz: undefined,
        enforce: true,
      }),
    ).toBeNull();
    expect(
      await authorizeTokenMint(user, ORG_B, {
        authz: undefined,
        enforce: true,
      }),
    ).toEqual({ status: 403, error: "Not authorized for this namespace" });
  });
});

/** Seed a token on `namespaceId` minted by `createdBy`; returns its id */
const seedToken = async (namespaceId: string, createdBy: string) => {
  const generated = generateApiToken();
  const [row] = await getDb()
    .insert(apiTokenTable)
    .values({
      name: `by ${createdBy}`,
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      namespaceId,
      scope: "write",
      createdBy,
    })
    .returning({ id: apiTokenTable.id });
  return row!.id;
};

const call = (
  app: ReturnType<typeof createTokensApi>,
  method: "GET" | "DELETE",
  path: string,
) =>
  app.handle(
    new Request(`http://localhost/api/tokens${path}`, {
      method,
      headers: { authorization: `Bearer ${userToken}` },
    }),
  );

const isActive = async (id: string) =>
  (await getDb().select().from(apiTokenTable)).find((row) => row.id === id)
    ?.isActive;

describe("workspace owners and admins manage every workspace token", () => {
  const OTHER_MEMBER = "22222222-2222-4222-8222-222222222222";
  let teammateToken: string;
  let foreignToken: string;
  let ownToken: string;

  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE api_token, repository, namespace CASCADE`,
    );
    const own = await namespaceFactory.create(getDb(), {
      name: "own",
      organizationId: ORG_A,
    });
    const other = await namespaceFactory.create(getDb(), {
      name: "other",
      organizationId: ORG_B,
    });
    teammateToken = await seedToken(own.id, OTHER_MEMBER);
    ownToken = await seedToken(own.id, TEST_USER_ID);
    foreignToken = await seedToken(other.id, OTHER_MEMBER);
  });

  afterEach(() => {
    mswServer.resetHandlers();
  });

  test("an admin lists every token of the workspace, with who minted it", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(true) }),
      "GET",
      `?organizationId=${ORG_A}`,
    );

    expect(res.status).toBe(200);
    const { tokens } = (await res.json()) as {
      tokens: Array<{ id: string; createdBy: string; tokenHash?: string }>;
    };
    expect(tokens.map((token) => token.id).sort()).toEqual(
      [teammateToken, ownToken].sort(),
    );
    expect(tokens.find((t) => t.id === teammateToken)?.createdBy).toBe(
      OTHER_MEMBER,
    );
    expect(tokens.every((token) => token.tokenHash === undefined)).toBe(true);
  });

  test("a member who is not an admin cannot list the workspace's tokens", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(false) }),
      "GET",
      `?organizationId=${ORG_A}`,
    );

    expect(res.status).toBe(403);
  });

  test("an admin of one workspace cannot list another's tokens", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(true) }),
      "GET",
      `?organizationId=${ORG_B}`,
    );

    expect(res.status).toBe(403);
  });

  test("an admin revokes a token another member minted", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(true) }),
      "DELETE",
      `/${teammateToken}`,
    );

    expect(res.status).toBe(200);
    expect(await isActive(teammateToken)).toBe(false);
  });

  test("a member who is not an admin cannot revoke a teammate's token", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(false) }),
      "DELETE",
      `/${teammateToken}`,
    );

    expect(res.status).toBe(404);
    expect(await isActive(teammateToken)).toBe(true);
  });

  test("anyone still revokes their own token", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(false) }),
      "DELETE",
      `/${ownToken}`,
    );

    expect(res.status).toBe(200);
    expect(await isActive(ownToken)).toBe(false);
  });

  test("an admin of one workspace cannot revoke another workspace's token", async () => {
    mswServer.use(userInfoHandlerWithOrgs([ORG_A]));

    const res = await call(
      createTokensApi({ authz: authzAnswering(true) }),
      "DELETE",
      `/${foreignToken}`,
    );

    expect(res.status).toBe(404);
    expect(await isActive(foreignToken)).toBe(true);
  });
});
