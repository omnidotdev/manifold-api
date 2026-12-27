import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { creatorScopeCeiling, resolveActiveToken } from "lib/auth/activeToken";
import { authenticateRegistryToken } from "lib/auth/registryToken";
import { generateApiToken } from "lib/auth/token";
import { authenticateCargoToken } from "lib/cargo/auth";
import { apiTokenTable } from "lib/db/schema";
import { authenticateNpmToken } from "lib/npm/auth";
import { authenticateOciToken } from "lib/oci/auth";
import { namespaceFactory } from "test/factories";

import type { CreatorCheckDeps } from "lib/auth/activeToken";
import type { TokenScope } from "lib/db/schema";

/**
 * An `mf_` token acts for the workspace that owns its namespace, so it must
 * stop working once its creator leaves that workspace, and act with no more
 * than its creator's current role allows, on every path that authenticates
 * one, even when no membership event ever arrives
 */

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CREATOR = "11111111-1111-4111-8111-111111111111";

type Role = "owner" | "admin" | "member";

const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };

/**
 * A Warden stand-in: `roles` maps a user to their role in ORG (absent means
 * not a member), and every question asked is recorded
 */
const warden = (roles: Record<string, Role>) => {
  const asked: string[] = [];
  const authz = {
    checkPermission: async (
      userId: string,
      _type: string,
      organizationId: string,
      relation: string,
    ) => {
      asked.push(`${userId}:${organizationId}:${relation}`);
      const role = organizationId === ORG ? roles[userId] : undefined;
      return !!role && RANK[role] >= RANK[relation as Role];
    },
  } as unknown as CreatorCheckDeps["authz"];
  return { authz, asked };
};

const unreachableWarden = {
  checkPermission: async () => {
    throw new Error("AuthZ check failed: 503");
  },
} as unknown as CreatorCheckDeps["authz"];

/** Seed a token on a namespace of `organizationId`; returns its plaintext */
const seedToken = async ({
  scope = "write",
  createdBy = CREATOR,
  organizationId = ORG as string | null,
}: {
  scope?: TokenScope;
  createdBy?: string;
  organizationId?: string | null;
} = {}) => {
  const ns = await namespaceFactory.create(getDb(), {
    name: `ns-${Math.random().toString(36).slice(2, 10)}`,
    organizationId,
  });
  const generated = generateApiToken();
  await getDb().insert(apiTokenTable).values({
    name: "ci",
    tokenHash: generated.hash,
    tokenPrefix: generated.prefix,
    namespaceId: ns.id,
    scope,
    createdBy,
  });
  return generated.plaintext;
};

/** Every path that authenticates an `mf_` token, as the scope it grants */
const PATHS: Array<
  [string, (token: string, deps: CreatorCheckDeps) => Promise<string | null>]
> = [
  [
    "registry (PyPI, WASM, schemas, webhooks)",
    async (token, deps) =>
      (await authenticateRegistryToken(`Bearer ${token}`, deps))?.scope ?? null,
  ],
  [
    "npm",
    async (token, deps) =>
      (await authenticateNpmToken(`Bearer ${token}`, deps))?.scope ?? null,
  ],
  [
    "cargo",
    async (token, deps) =>
      (await authenticateCargoToken(token, deps))?.scope ?? null,
  ],
  [
    "OCI",
    async (token, deps) =>
      (
        await authenticateOciToken(
          `Basic ${Buffer.from(`token:${token}`).toString("base64")}`,
          deps,
        )
      )?.scope ?? null,
  ],
];

beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE TABLE api_token, namespace CASCADE`);
});

describe.each(PATHS)("%s token authentication", (_name, authenticate) => {
  test("works while its creator is a member of the namespace's workspace", async () => {
    const token = await seedToken();
    const { authz } = warden({ [CREATOR]: "member" });

    expect(await authenticate(token, { authz, enforce: true })).toBe("write");
  });

  test("is refused once its creator has left the workspace", async () => {
    const token = await seedToken();
    const { authz } = warden({});

    expect(await authenticate(token, { authz, enforce: true })).toBeNull();
  });

  test("is refused when Warden cannot answer", async () => {
    const token = await seedToken();

    expect(
      await authenticate(token, { authz: unreachableWarden, enforce: true }),
    ).toBeNull();
  });

  test("an admin token acts as write once its creator is no longer an admin", async () => {
    const token = await seedToken({ scope: "admin" });

    expect(
      await authenticate(token, {
        authz: warden({ [CREATOR]: "admin" }).authz,
        enforce: true,
      }),
    ).toBe("admin");
    expect(
      await authenticate(token, {
        authz: warden({ [CREATOR]: "member" }).authz,
        enforce: true,
      }),
    ).toBe("write");
  });
});

describe("tokens no person minted", () => {
  test("an OIDC trusted publishing token is not held to a membership", async () => {
    const token = await seedToken({ createdBy: "oidc:repo:acme/app" });
    const { authz, asked } = warden({});

    expect(
      (await resolveActiveToken(token, { authz, enforce: true }))?.scope,
    ).toBe("write");
    expect(asked).toEqual([]);
  });

  test("a platform token is not held to a membership", async () => {
    const token = await seedToken({
      createdBy: "broker:system:serviceaccount:fractal-system:fractal-operator",
    });
    const { authz, asked } = warden({});

    const auth = await authenticateOciToken(`Bearer ${token}`, {
      authz,
      enforce: true,
    });

    expect(auth?.platform).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("creatorScopeCeiling", () => {
  const token = {
    createdBy: CREATOR,
    organizationId: ORG,
    scope: "admin" as TokenScope,
  };

  test("asks Warden about the creator on the namespace's workspace", async () => {
    const { authz, asked } = warden({ [CREATOR]: "owner" });

    expect(await creatorScopeCeiling(token, { authz, enforce: true })).toBe(
      "admin",
    );
    expect(asked).toEqual([`${CREATOR}:${ORG}:admin`]);
  });

  test("a read or write token only needs membership", async () => {
    const { authz, asked } = warden({ [CREATOR]: "member" });

    expect(
      await creatorScopeCeiling(
        { ...token, scope: "read" },
        { authz, enforce: true },
      ),
    ).toBe("read");
    expect(asked).toEqual([`${CREATOR}:${ORG}:member`]);
  });

  test("checks nothing for a namespace that belongs to no workspace", async () => {
    const { authz, asked } = warden({});

    expect(
      await creatorScopeCeiling(
        { ...token, organizationId: null },
        { authz, enforce: true },
      ),
    ).toBe("admin");
    expect(asked).toEqual([]);
  });

  test("checks nothing on an instance without workspaces", async () => {
    const { authz, asked } = warden({});

    expect(await creatorScopeCeiling(token, { authz, enforce: false })).toBe(
      "admin",
    );
    expect(asked).toEqual([]);
  });
});

describe("resolveActiveToken", () => {
  test("a deactivated token never reaches the check", async () => {
    const token = await seedToken();
    await getDb().execute(sql`UPDATE api_token SET is_active = false`);
    const { authz, asked } = warden({ [CREATOR]: "member" });

    expect(await resolveActiveToken(token, { authz, enforce: true })).toBeNull();
    expect(asked).toEqual([]);
  });

  test("an expired token never reaches the check", async () => {
    const token = await seedToken();
    await getDb().execute(
      sql`UPDATE api_token SET expires_at = now() - interval '1 minute'`,
    );
    const { authz, asked } = warden({ [CREATOR]: "member" });

    expect(await resolveActiveToken(token, { authz, enforce: true })).toBeNull();
    expect(asked).toEqual([]);
  });
});
