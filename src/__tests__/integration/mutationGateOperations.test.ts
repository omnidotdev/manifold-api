import { beforeEach, describe, expect, test } from "bun:test";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { eq, sql } from "drizzle-orm";
import { useGrafast } from "grafast/envelop";
import { createYoga } from "graphql-yoga";
import { createWithPgClient } from "postgraphile/adaptors/pg";

import { namespaceTable, repositoryTable } from "lib/db/schema";
import createBillingPlugin from "lib/graphql/plugins/billing.plugin";
import createMutationScopePlugin from "lib/graphql/plugins/mutationScope.plugin";
import createScopeEnforcementPlugin from "lib/graphql/plugins/scopeEnforcement.plugin";
import { namespaceFactory } from "test/factories/namespace.factory";
import { repositoryFactory } from "test/factories/repository.factory";

import type { EntitlementsResponse } from "@omnidotdev/providers";
import type { Plugin } from "graphql-yoga";
import type { ContextObserver } from "lib/graphql/createGraphqlContext";

const ORG = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const OTHER_ORG = "dddddddd-dddd-dddd-dddd-dddddddddddd";

const getTestDb = () => globalThis.__TEST_DATABASE__;

const allowAll = { checkPermission: () => Promise.resolve(true) };

/** The server's gates, in the server's order */
const gates = (): Plugin[] => [
  createScopeEnforcementPlugin(),
  createMutationScopePlugin({ authz: allowAll }),
];

/** Run a request through yoga with `operationName` passed as a client would */
const exec = async (
  observer: ContextObserver,
  plugins: Plugin[],
  query: string,
  operationName?: string,
) => {
  const { pool, db } = getTestDb();
  const withPgClient = createWithPgClient({ pool });
  const yoga = createYoga({
    schema: globalThis.__TEST_SCHEMA__,
    context: async () => ({
      db,
      observer,
      withPgClient,
      pgSettings: {},
      pgSubscriber: null,
      request: new Request("http://localhost/graphql"),
    }),
    plugins: [
      ...plugins,
      useParserCache(),
      useValidationCache(),
      useGrafast(),
    ],
  });
  const res = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, operationName }),
  });
  return (await res.json()) as {
    data?: unknown;
    errors?: { message: string; extensions?: { code?: string } }[];
  };
};

const readToken = (namespaceId: string): ContextObserver => ({
  id: "token:read",
  name: "read token",
  organizations: [ORG],
  isApiToken: true,
  tokenId: "t",
  tokenName: "t",
  scope: "read",
  namespaceId,
  repositoryId: null,
});

const member: ContextObserver = {
  id: "user-c",
  name: "Member",
  organizations: [ORG],
};

const exists = async (id: string) =>
  (
    await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, id))
  ).length > 0;

const seed = async () => {
  const { db } = getTestDb();
  const ns = await namespaceFactory.create(db, {
    name: "bound-ns",
    organizationId: ORG,
  });
  const otherNs = await namespaceFactory.create(db, {
    name: "other-ns",
    organizationId: ORG,
  });
  const foreignNs = await namespaceFactory.create(db, {
    name: "foreign-ns",
    organizationId: OTHER_ORG,
  });
  const otherRepo = await repositoryFactory.create(db, {
    namespaceId: otherNs.id,
    name: "other-private",
    isPublic: false,
  });
  const foreignRepo = await repositoryFactory.create(db, {
    namespaceId: foreignNs.id,
    name: "foreign-private",
    isPublic: false,
  });
  return { ns, otherRepo, foreignRepo };
};

const deleteRepository = (id: string) =>
  `deleteRepository(input: { rowId: "${id}" }) { repository { rowId } }`;

describe("mutation gates check the operation that runs and every root field", () => {
  beforeEach(async () => {
    await getTestDb().db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, api_token, namespace CASCADE`,
    );
  });

  test("a read token cannot delete through an inline fragment", async () => {
    const { ns, otherRepo } = await seed();
    const result = await exec(
      readToken(ns.id),
      gates(),
      `mutation { ... on Mutation { ${deleteRepository(otherRepo.id)} } }`,
    );

    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(await exists(otherRepo.id)).toBe(true);
  });

  test("a read token cannot delete through a named fragment", async () => {
    const { ns, otherRepo } = await seed();
    const result = await exec(
      readToken(ns.id),
      gates(),
      `mutation { ...F } fragment F on Mutation { ${deleteRepository(otherRepo.id)} }`,
    );

    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(await exists(otherRepo.id)).toBe(true);
  });

  test("a read token cannot delete in a second operation picked by operationName", async () => {
    const { ns, otherRepo } = await seed();
    const result = await exec(
      readToken(ns.id),
      gates(),
      `query Decoy { __typename } mutation Real { ${deleteRepository(otherRepo.id)} }`,
      "Real",
    );

    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(await exists(otherRepo.id)).toBe(true);
  });

  test("a member cannot delete another workspace's repository through an inline fragment", async () => {
    const { foreignRepo } = await seed();
    const result = await exec(
      member,
      gates(),
      `mutation { ... on Mutation { ${deleteRepository(foreignRepo.id)} } }`,
    );

    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(await exists(foreignRepo.id)).toBe(true);
  });

  test("a member cannot delete another workspace's repository in an operation picked by operationName", async () => {
    const { foreignRepo } = await seed();
    const result = await exec(
      member,
      gates(),
      `query Decoy { __typename } mutation Real { ${deleteRepository(foreignRepo.id)} }`,
      "Real",
    );

    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(await exists(foreignRepo.id)).toBe(true);
  });

  test("a member still deletes a repository of their own workspace", async () => {
    const { otherRepo } = await seed();
    const result = await exec(
      member,
      gates(),
      `mutation { ${deleteRepository(otherRepo.id)} }`,
    );

    expect(result.errors).toBeUndefined();
    expect(await exists(otherRepo.id)).toBe(false);
  });

  test("a read token still runs a query picked by operationName", async () => {
    const { ns, otherRepo } = await seed();
    const result = await exec(
      readToken(ns.id),
      gates(),
      `mutation Real { ${deleteRepository(otherRepo.id)} } query Read { __typename }`,
      "Read",
    );

    expect(result.errors).toBeUndefined();
    expect(await exists(otherRepo.id)).toBe(true);
  });
});

describe("plan limits check every namespace create", () => {
  beforeEach(async () => {
    await getTestDb().db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, api_token, namespace CASCADE`,
    );
  });

  // A plan that allows a single namespace
  const oneNamespace = async (): Promise<EntitlementsResponse> =>
    ({
      entitlements: [
        { featureKey: "max_namespaces", value: "1" },
        { featureKey: "tier", value: "free" },
      ],
    }) as unknown as EntitlementsResponse;

  const billing = () => [
    createBillingPlugin({ resolveEntitlements: oneNamespace }),
  ];

  const create = (alias: string, name: string) =>
    `${alias}: createNamespace(input: { namespace: { name: "${name}", organizationId: "${ORG}" } }) { namespace { rowId } }`;

  const namespaceCount = async () =>
    (
      await getTestDb()
        .db.select()
        .from(namespaceTable)
        .where(eq(namespaceTable.organizationId, ORG))
    ).length;

  test("an inline input counts against the limit", async () => {
    await namespaceFactory.create(getTestDb().db, {
      name: "existing",
      organizationId: ORG,
    });

    const result = await exec(
      member,
      billing(),
      `mutation { ${create("a", "inline-ns")} }`,
    );

    expect(result.errors?.[0]?.extensions?.code).toBe(
      "BILLING_LIMIT_EXCEEDED",
    );
    expect(await namespaceCount()).toBe(1);
  });

  test("aliased creates in one request count together", async () => {
    const result = await exec(
      member,
      billing(),
      `mutation { ${create("a", "first-ns")} ${create("b", "second-ns")} }`,
    );

    expect(result.errors?.[0]?.extensions?.code).toBe(
      "BILLING_LIMIT_EXCEEDED",
    );
    expect(await namespaceCount()).toBe(0);
  });

  test("a create inside a fragment is refused", async () => {
    const result = await exec(
      member,
      billing(),
      `mutation { ... on Mutation { ${create("a", "fragment-ns")} } }`,
    );

    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(await namespaceCount()).toBe(0);
  });

  test("a single create within the limit still works", async () => {
    const result = await exec(
      member,
      billing(),
      `mutation { ${create("a", "first-ns")} }`,
    );

    expect(result.errors).toBeUndefined();
    expect(await namespaceCount()).toBe(1);
  });
});
