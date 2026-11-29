import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { createBrokerApi } from "lib/api/broker";
import { parseRegistryTokenBrokers } from "lib/broker/config";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { apiTokenTable, namespaceTable, repositoryTable } from "lib/db/schema";
import { authorizeOci } from "lib/oci/auth";
import { namespaceFactory, repositoryFactory } from "test/factories";
import { generateTestToken } from "test/setup/mswServer";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";
const OTHER_ORG = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const SUBJECT = "system:serviceaccount:fractal-system:fractal-operator";
const PUBLIC_HOST = "api.manifold.example";

const brokers = parseRegistryTokenBrokers(
  JSON.stringify([
    {
      issuer: AUTH_BASE_URL,
      audience: "manifold",
      subject: SUBJECT,
      jwksUri: `${AUTH_BASE_URL}/.well-known/jwks.json`,
      namespacePrefix: "fractal-",
      organizationId: PLATFORM_ORG,
    },
  ]),
);

const app = createBrokerApi({ brokers, db: getDb(), publicHost: PUBLIC_HOST });

/** An identity token for the operator, signed by the mocked issuer */
const identity = (over: Record<string, unknown> = {}) =>
  generateTestToken({ sub: SUBJECT, aud: "manifold", ...over });

const call = async (
  method: "POST" | "DELETE",
  path: string,
  {
    body,
    token,
    host = "manifold-api.fractal-manifold.svc.cluster.local:4000",
    api = app,
  }: {
    body?: Record<string, unknown>;
    token?: string;
    host?: string;
    api?: ReturnType<typeof createBrokerApi>;
  } = {},
) => {
  const headers: Record<string, string> = { host };
  if (body) headers["content-type"] = "application/json";
  const bearer = token ?? (await identity());
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return api.handle(
    new Request(`http://localhost/api/broker${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
};

type Minted = {
  token: {
    id: string;
    namespace: string;
    repository: string | null;
    scope: string;
    expiresAt: string;
  };
  plaintextToken: string;
};

describe("registry token broker", () => {
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE api_token, artifact, tag, repository, namespace CASCADE`,
    );
  });

  test("a pull token provisions the project namespace and reads all of it", async () => {
    const response = await call("POST", "/tokens", {
      body: { namespace: "fractal-core", scope: "read" },
    });
    expect(response.status).toBe(200);
    const minted = (await response.json()) as Minted;
    expect(minted.plaintextToken).toStartWith("mf_");
    expect(minted.token.scope).toBe("read");
    expect(minted.token.repository).toBeNull();
    // RFC 3339, about the default 30 days out
    expect(minted.token.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    const days =
      (new Date(minted.token.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);

    const [namespace] = await getDb()
      .select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "fractal-core"));
    expect(namespace?.organizationId).toBe(PLATFORM_ORG);

    const auth = `Bearer ${minted.plaintextToken}`;
    expect((await authorizeOci("fractal-core", "website", "read", auth)).ok).toBe(
      true,
    );
    // not over the public host: platform tokens are only used in-cluster
    expect(
      (await authorizeOci("fractal-core", "website", "read", auth, true)).ok,
    ).toBe(false);
    expect(
      (await authorizeOci("fractal-core", "website", "write", auth)).ok,
    ).toBe(false);
    // another project's images stay out of reach
    expect(
      (await authorizeOci("fractal-matterforge", "website", "read", auth)).ok,
    ).toBe(false);
    expect((await authorizeOci("omni", "website", "read", auth)).ok).toBe(false);
  });

  test("a push token writes exactly the one repository it names", async () => {
    const response = await call("POST", "/tokens", {
      body: {
        namespace: "fractal-matterforge",
        scope: "write",
        repository: "website",
        ttlSeconds: 1800,
      },
    });
    expect(response.status).toBe(200);
    const minted = (await response.json()) as Minted;
    expect(minted.token.repository).toBe("website");

    const [repository] = await getDb()
      .select()
      .from(repositoryTable)
      .where(eq(repositoryTable.name, "website"));
    expect(repository?.isPublic).toBe(false);

    const auth = `Bearer ${minted.plaintextToken}`;
    expect(
      (await authorizeOci("fractal-matterforge", "website", "write", auth)).ok,
    ).toBe(true);
    expect(
      (await authorizeOci("fractal-matterforge", "api", "write", auth)).ok,
    ).toBe(false);
    expect(
      (await authorizeOci("fractal-matterforge", "api", "read", auth)).ok,
    ).toBe(false);
    expect((await authorizeOci("omni", "website", "write", auth)).ok).toBe(
      false,
    );
  });

  test("never reaches outside its prefix or mints admin", async () => {
    for (const body of [
      { namespace: "omni", scope: "read" },
      { namespace: "omnidotdev", scope: "write", repository: "herald" },
      { namespace: "fractal-core", scope: "admin" },
      { namespace: "fractal-core", scope: "write" },
    ]) {
      const response = await call("POST", "/tokens", { body });
      expect([400, 403]).toContain(response.status);
    }
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
    expect(await getDb().select().from(namespaceTable)).toHaveLength(0);
  });

  test("never adopts a namespace owned by another organization", async () => {
    await namespaceFactory.create(getDb(), {
      name: "fractal-squatted",
      organizationId: OTHER_ORG,
    });
    await namespaceFactory.create(getDb(), { name: "fractal-orphan" });

    for (const namespace of ["fractal-squatted", "fractal-orphan"]) {
      const response = await call("POST", "/tokens", {
        body: { namespace, scope: "read" },
      });
      expect(response.status).toBe(409);
    }
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
  });

  test("refuses identities it was not configured for", async () => {
    const body = { namespace: "fractal-core", scope: "read" };
    const refused = [
      await identity({ sub: "system:serviceaccount:fractal-core:default" }),
      await identity({ aud: "other" }),
      "not-a-jwt",
    ];
    for (const token of refused) {
      const response = await call("POST", "/tokens", { body, token });
      expect(response.status).toBe(401);
    }

    const unconfigured = createBrokerApi({ brokers: [], db: getDb() });
    const response = await call("POST", "/tokens", {
      body,
      api: unconfigured,
    });
    expect(response.status).toBe(401);
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
  });

  test("refuses calls through the public host unless allowed", async () => {
    const body = { namespace: "fractal-core", scope: "read" };
    const viaPublic = await call("POST", "/tokens", {
      body,
      host: PUBLIC_HOST,
    });
    expect(viaPublic.status).toBe(401);

    const open = createBrokerApi({
      brokers: brokers.map((b) => ({ ...b, allowPublicHost: true })),
      db: getDb(),
      publicHost: PUBLIC_HOST,
    });
    const allowed = await call("POST", "/tokens", {
      body,
      host: PUBLIC_HOST,
      api: open,
    });
    expect(allowed.status).toBe(200);
  });

  test("revokes only the tokens it minted", async () => {
    const minted = (await (
      await call("POST", "/tokens", {
        body: { namespace: "fractal-core", scope: "write", repository: "api" },
      })
    ).json()) as Minted;

    const revoked = await call("DELETE", `/tokens/${minted.token.id}`);
    expect(revoked.status).toBe(200);
    expect(
      (
        await authorizeOci(
          "fractal-core",
          "api",
          "write",
          `Bearer ${minted.plaintextToken}`,
        )
      ).ok,
    ).toBe(false);

    const [namespace] = await getDb()
      .select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "fractal-core"));
    const [userToken] = await getDb()
      .insert(apiTokenTable)
      .values({
        name: "a user's token",
        tokenHash: "hash",
        tokenPrefix: "mf_userxxxx",
        namespaceId: namespace.id,
        scope: "read",
        createdBy: "user-1",
      })
      .returning();
    const foreign = await call("DELETE", `/tokens/${userToken.id}`);
    expect(foreign.status).toBe(404);
    const [stillActive] = await getDb()
      .select()
      .from(apiTokenTable)
      .where(eq(apiTokenTable.id, userToken.id));
    expect(stillActive?.isActive).toBe(true);
  });
});

describe("registry token broker: shared repositories", () => {
  const sharing = createBrokerApi({
    brokers: brokers.map((b) => ({
      ...b,
      sharedRepositories: [
        "elsewhere/heartbeat-api",
        "omni/heartbeat-api",
        "omni/not-pushed-yet",
      ],
    })),
    db: getDb(),
    publicHost: PUBLIC_HOST,
  });

  /** The platform's `omni` namespace with two private images, and another org's */
  const seed = async () => {
    const db = getDb();
    const omni = await namespaceFactory.create(db, {
      name: "omni",
      organizationId: PLATFORM_ORG,
    });
    const shared = await repositoryFactory.create(db, {
      namespaceId: omni.id,
      name: "heartbeat-api",
      artifactType: "container",
      isPublic: false,
    });
    await repositoryFactory.create(db, {
      namespaceId: omni.id,
      name: "heartbeat-app",
      artifactType: "container",
      isPublic: false,
    });
    const elsewhere = await namespaceFactory.create(db, {
      name: "elsewhere",
      organizationId: OTHER_ORG,
    });
    await repositoryFactory.create(db, {
      namespaceId: elsewhere.id,
      name: "heartbeat-api",
      artifactType: "container",
      isPublic: false,
    });
    return { omni, shared };
  };

  const counts = async () => ({
    namespaces: (await getDb().select().from(namespaceTable)).length,
    repositories: (await getDb().select().from(repositoryTable)).length,
  });

  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE api_token, artifact, tag, repository, namespace CASCADE`,
    );
  });

  test("a read token reads exactly the shared repository and provisions nothing", async () => {
    const { omni, shared } = await seed();
    const before = await counts();

    const response = await call("POST", "/tokens", {
      body: {
        namespace: "omni",
        scope: "read",
        repository: "heartbeat-api",
        name: "fractal:shared:fractal-prj-x",
      },
      api: sharing,
    });
    expect(response.status).toBe(200);
    const minted = (await response.json()) as Minted;
    expect(minted.token).toMatchObject({
      namespace: "omni",
      repository: "heartbeat-api",
      scope: "read",
    });
    expect(await counts()).toEqual(before);

    const [row] = await getDb()
      .select()
      .from(apiTokenTable)
      .where(eq(apiTokenTable.id, minted.token.id));
    expect(row).toMatchObject({
      namespaceId: omni.id,
      repositoryId: shared.id,
      scope: "read",
      createdBy: `broker:${SUBJECT}`,
      name: "fractal:shared:fractal-prj-x",
    });

    const auth = `Bearer ${minted.plaintextToken}`;
    const lastUsed = async () =>
      (
        await getDb()
          .select({ lastUsedAt: apiTokenTable.lastUsedAt })
          .from(apiTokenTable)
          .where(eq(apiTokenTable.id, minted.token.id))
      )[0]?.lastUsedAt ?? null;
    // a refused use never marks the token used (kubelet would fall back to
    // its next credential, so a refused token must not look in use)
    expect(
      (await authorizeOci("omni", "heartbeat-app", "read", auth)).ok,
    ).toBe(false);
    await Bun.sleep(50);
    expect(await lastUsed()).toBeNull();
    expect(
      (await authorizeOci("omni", "heartbeat-api", "read", auth)).ok,
    ).toBe(true);
    for (let i = 0; i < 20 && (await lastUsed()) === null; i++) {
      await Bun.sleep(25);
    }
    expect(await lastUsed()).not.toBeNull();
    // a platform token copied out of the cluster reads nothing from outside it
    expect(
      (await authorizeOci("omni", "heartbeat-api", "read", auth, true)).ok,
    ).toBe(false);
    expect(
      (await authorizeOci("omni", "heartbeat-api", "write", auth)).ok,
    ).toBe(false);
    // its sibling in the same namespace, and other namespaces, stay out of reach
    expect(
      (await authorizeOci("omni", "heartbeat-app", "read", auth)).ok,
    ).toBe(false);
    expect(
      (await authorizeOci("elsewhere", "heartbeat-api", "read", auth)).ok,
    ).toBe(false);
  });

  test("a listed repository that does not exist is never created", async () => {
    await seed();
    const before = await counts();
    const response = await call("POST", "/tokens", {
      body: { namespace: "omni", scope: "read", repository: "not-pushed-yet" },
      api: sharing,
    });
    expect(response.status).toBe(404);
    expect(await counts()).toEqual(before);
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
  });

  test("a listed repository another organization owns is refused", async () => {
    await seed();
    const response = await call("POST", "/tokens", {
      body: {
        namespace: "elsewhere",
        scope: "read",
        repository: "heartbeat-api",
      },
      api: sharing,
    });
    expect(response.status).toBe(409);
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
  });

  test("an unlisted repository, a write, or the whole namespace is refused", async () => {
    await seed();
    for (const body of [
      { namespace: "omni", scope: "read", repository: "heartbeat-app" },
      { namespace: "omni", scope: "write", repository: "heartbeat-api" },
      { namespace: "omni", scope: "read" },
    ]) {
      const response = await call("POST", "/tokens", { body, api: sharing });
      expect(response.status).toBe(403);
    }
    expect(await getDb().select().from(apiTokenTable)).toHaveLength(0);
  });
});
