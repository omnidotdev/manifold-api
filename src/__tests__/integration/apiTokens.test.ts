import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { authorizeTokenMint, createTokensApi } from "lib/api/tokens";
import { apiTokenTable } from "lib/db/schema";
import { namespaceFactory, repositoryFactory } from "test/factories";
import {
  mswServer,
  TEST_TOKEN,
  TEST_USER_ID,
  userInfoHandlerWithOrgs,
} from "test/setup/mswServer";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const getDb = () => globalThis.__TEST_DATABASE__.db;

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
        authorization: `Bearer ${TEST_TOKEN}`,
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
