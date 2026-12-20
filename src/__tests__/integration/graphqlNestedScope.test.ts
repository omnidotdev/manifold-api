import { describe, expect, test } from "bun:test";

import { artifactFactory } from "test/factories/artifact.factory";
import { namespaceFactory } from "test/factories/namespace.factory";
import { repositoryFactory } from "test/factories/repository.factory";
import { setupTestContext } from "test/setup/testContext";

import { apiTokenTable, scanResultTable, tagTable } from "lib/db/schema";

import type {
  SelectArtifact,
  SelectNamespace,
  SelectRepository,
} from "lib/db/schema";

const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const ctx = setupTestContext();

/** Shared by both seeded token hashes, which must differ */
const TOKEN_HASH = "a".repeat(63);

interface Seeded {
  nsA: SelectNamespace;
  nsB: SelectNamespace;
  repoAPrivate: SelectRepository;
  repoAPublic: SelectRepository;
  repoBPrivate: SelectRepository;
  artifactAPrivate: SelectArtifact;
  artifactBPrivate: SelectArtifact;
}

/**
 * Org A owns one public and one private repository, so its namespace is
 * visible to everyone through the public one. The caller belongs to org B
 */
const seed = async (): Promise<Seeded> => {
  const { db } = ctx;

  const nsA = await namespaceFactory.create(db, {
    name: "org-a-ns",
    organizationId: ORG_A,
  });
  const nsB = await namespaceFactory.create(db, {
    name: "org-b-ns",
    organizationId: ORG_B,
  });
  const repoAPrivate = await repositoryFactory.create(db, {
    namespaceId: nsA.id,
    name: "a-private",
    isPublic: false,
  });
  const repoAPublic = await repositoryFactory.create(db, {
    namespaceId: nsA.id,
    name: "a-public",
    isPublic: true,
  });
  const repoBPrivate = await repositoryFactory.create(db, {
    namespaceId: nsB.id,
    name: "b-private",
    isPublic: false,
  });
  const artifactAPrivate = await artifactFactory.create(db, {
    repositoryId: repoAPrivate.id,
  });
  const artifactBPrivate = await artifactFactory.create(db, {
    repositoryId: repoBPrivate.id,
  });
  await db.insert(tagTable).values([
    {
      repositoryId: repoAPrivate.id,
      artifactId: artifactAPrivate.id,
      name: "latest",
    },
    {
      repositoryId: repoBPrivate.id,
      artifactId: artifactBPrivate.id,
      name: "latest",
    },
  ]);
  await db.insert(scanResultTable).values({
    artifactId: artifactBPrivate.id,
    status: "completed",
  });
  await db.insert(apiTokenTable).values([
    {
      name: "ci",
      tokenHash: `${TOKEN_HASH}a`,
      tokenPrefix: "mf_aaaa",
      namespaceId: nsA.id,
      repositoryId: repoAPublic.id,
      createdBy: "user-a",
    },
    {
      name: "ci",
      tokenHash: `${TOKEN_HASH}b`,
      tokenPrefix: "mf_aaab",
      namespaceId: nsA.id,
      createdBy: "user-a",
    },
  ]);

  return {
    nsA,
    nsB,
    repoAPrivate,
    repoAPublic,
    repoBPrivate,
    artifactAPrivate,
    artifactBPrivate,
  };
};

/** A dashboard (JWT) observer who belongs to org B only */
const orgBMember = { id: "user-b", name: "B User", organizations: [ORG_B] };

/** A signed-in account with no workspace, which sees only public rows */
const noOrgUser = { id: "user-x", name: "X User", organizations: [] };

const outsiders = [
  ["a member of another org", orgBMember],
  ["an account with no org", noOrgUser],
] as const;

describe("API tokens are not readable through GraphQL", () => {
  const probes: [name: string, query: string][] = [
    [
      "through a public repository",
      "{ repositories { nodes { apiTokens { nodes { tokenHash scope createdBy } } } } }",
    ],
    [
      "through a namespace",
      "{ namespaces { nodes { apiTokens { nodes { tokenHash scope createdBy } } } } }",
    ],
    ["at the root", "{ apiTokens { nodes { tokenHash scope createdBy } } }"],
  ];

  for (const [callerName, caller] of outsiders) {
    for (const [probeName, query] of probes) {
      test(`${callerName} cannot read tokens ${probeName}`, async () => {
        await seed();

        const result = await ctx.graphqlAs(caller).execute(query);

        expect(result.errors ?? []).not.toHaveLength(0);
        expect(JSON.stringify(result.data ?? null)).not.toContain(TOKEN_HASH);
      });
    }
  }
});

describe("nested reads are scoped like root reads", () => {
  for (const [callerName, caller] of outsiders) {
    test(`${callerName} sees only a foreign namespace's public repositories`, async () => {
      const seeded = await seed();

      const result = await ctx.graphqlAs(caller).execute<{
        namespaces: {
          nodes: Array<{
            rowId: string;
            repositories: {
              totalCount: number;
              nodes: Array<{
                rowId: string;
                artifacts: { nodes: Array<{ rowId: string }> };
                tags: { nodes: Array<{ rowId: string }> };
              }>;
            };
          }>;
        };
      }>(/* GraphQL */ `
        {
          namespaces {
            nodes {
              rowId
              repositories {
                totalCount
                nodes {
                  rowId
                  artifacts { nodes { rowId } }
                  tags { nodes { rowId } }
                }
              }
            }
          }
        }
      `);

      expect(result.errors).toBeUndefined();
      const nsA = result.data?.namespaces.nodes.find(
        (node) => node.rowId === seeded.nsA.id,
      );
      expect(nsA?.repositories.totalCount).toBe(1);
      expect(nsA?.repositories.nodes.map((node) => node.rowId)).toEqual([
        seeded.repoAPublic.id,
      ]);

      const text = JSON.stringify(result.data);
      expect(text).not.toContain(seeded.repoAPrivate.id);
      expect(text).not.toContain(seeded.artifactAPrivate.id);
    });

    test(`${callerName} cannot look up a foreign private repository by name`, async () => {
      const seeded = await seed();

      const result = await ctx.graphqlAs(caller).execute<{
        namespaceByName: {
          repositories: { nodes: Array<{ rowId: string }> };
        } | null;
      }>(
        /* GraphQL */ `
          query ($name: String!, $repo: String!) {
            namespaceByName(name: $name) {
              repositories(condition: { name: $repo }, first: 1) {
                nodes { rowId }
              }
            }
          }
        `,
        { name: seeded.nsA.name, repo: seeded.repoAPrivate.name },
      );

      expect(result.errors).toBeUndefined();
      expect(result.data?.namespaceByName?.repositories.nodes).toEqual([]);
    });

    test(`${callerName} cannot reach a private repository from its artifact's tag`, async () => {
      const seeded = await seed();

      const result = await ctx.graphqlAs(caller).execute(/* GraphQL */ `
        {
          repositories {
            nodes {
              namespace {
                repositories { nodes { rowId tags { nodes { artifact { rowId } } } } }
              }
            }
          }
        }
      `);

      expect(result.errors).toBeUndefined();
      const text = JSON.stringify(result.data);
      expect(text).not.toContain(seeded.repoAPrivate.id);
      expect(text).not.toContain(seeded.artifactAPrivate.id);
    });
  }
});

describe("rows cannot be filtered on related rows", () => {
  const probes: [name: string, query: string][] = [
    [
      "a namespace by its repositories",
      '{ namespaces(filter: { repositories: { some: { name: { startsWith: "a-p" } } } }) { nodes { rowId } } }',
    ],
    [
      "a namespace by whether it has repositories",
      "{ namespaces(filter: { repositoriesExist: true }) { nodes { rowId } } }",
    ],
    [
      "a repository by its namespace",
      '{ repositories(filter: { namespace: { name: { startsWith: "org-a" } } }) { nodes { rowId } } }',
    ],
    [
      "an artifact by its repository",
      "{ artifacts(filter: { repository: { isPublic: { equalTo: false } } }) { nodes { rowId } } }",
    ],
  ];

  for (const [name, query] of probes) {
    test(`a member of another org cannot filter ${name}`, async () => {
      await seed();

      const result = await ctx.graphqlAs(orgBMember).execute(query);

      expect(result.errors ?? []).not.toHaveLength(0);
      expect(result.data ?? null).toBeNull();
    });
  }
});

describe("the dashboard's reads still work for a member", () => {
  test("namespaces list their repository counts", async () => {
    const seeded = await seed();

    const result = await ctx.graphqlAs(orgBMember).execute<{
      namespaces: {
        nodes: Array<{ rowId: string; repositories: { totalCount: number } }>;
      };
    }>(/* GraphQL */ `
      query Namespaces($condition: NamespaceCondition, $first: Int) {
        namespaces(condition: $condition, first: $first) {
          nodes { id rowId name description createdAt repositories { totalCount } }
          pageInfo { hasNextPage endCursor }
          totalCount
        }
      }
    `);

    expect(result.errors).toBeUndefined();
    const nsB = result.data?.namespaces.nodes.find(
      (node) => node.rowId === seeded.nsB.id,
    );
    expect(nsB?.repositories.totalCount).toBe(1);
  });

  test("a repository resolves through its namespace by name", async () => {
    const seeded = await seed();

    const result = await ctx.graphqlAs(orgBMember).execute<{
      namespaceByName: {
        repositories: { nodes: Array<{ rowId: string }> };
      } | null;
    }>(
      /* GraphQL */ `
        query NamespaceRepository($namespaceName: String!, $repositoryName: String!) {
          namespaceByName(name: $namespaceName) {
            id
            rowId
            repositories(condition: { name: $repositoryName }, first: 1) {
              nodes { id rowId name }
            }
          }
        }
      `,
      { namespaceName: seeded.nsB.name, repositoryName: seeded.repoBPrivate.name },
    );

    expect(result.errors).toBeUndefined();
    expect(
      result.data?.namespaceByName?.repositories.nodes.map((n) => n.rowId),
    ).toEqual([seeded.repoBPrivate.id]);
  });

  test("a repository page reads its namespace, artifacts, tags and scans", async () => {
    const seeded = await seed();

    const result = await ctx.graphqlAs(orgBMember).execute<{
      repository: {
        namespace: { rowId: string };
        artifacts: {
          totalCount: number;
          nodes: Array<{
            rowId: string;
            scanResults: { nodes: Array<{ status: string }> };
          }>;
        };
        tags: {
          totalCount: number;
          nodes: Array<{ artifact: { digest: string } }>;
        };
      } | null;
    }>(
      /* GraphQL */ `
        query ($rowId: UUID!) {
          repository(rowId: $rowId) {
            namespace { id rowId name }
            artifacts(orderBy: [PRIMARY_KEY_DESC]) {
              totalCount
              nodes {
                rowId
                scanResults(first: 1, orderBy: [PRIMARY_KEY_DESC]) {
                  nodes { status critical high medium low unknown scannedAt }
                }
              }
            }
            tags {
              totalCount
              nodes { rowId name artifact { digest size } }
            }
          }
        }
      `,
      { rowId: seeded.repoBPrivate.id },
    );

    expect(result.errors).toBeUndefined();
    const repository = result.data?.repository;
    expect(repository?.namespace.rowId).toBe(seeded.nsB.id);
    expect(repository?.artifacts.totalCount).toBe(1);
    expect(repository?.artifacts.nodes[0]?.scanResults.nodes).toHaveLength(1);
    expect(repository?.tags.totalCount).toBe(1);
    expect(repository?.tags.nodes[0]?.artifact.digest).toBe(
      seeded.artifactBPrivate.digest,
    );
  });

  test("search finds own and public repositories with their namespace", async () => {
    const seeded = await seed();

    const result = await ctx.graphqlAs(orgBMember).execute<{
      repositories: {
        nodes: Array<{ rowId: string; namespace: { rowId: string } }>;
      };
    }>(
      /* GraphQL */ `
        query SearchRepositories($query: String!, $first: Int) {
          repositories(filter: { name: { includesInsensitive: $query } }, first: $first) {
            nodes { id rowId name namespace { rowId name } }
            totalCount
          }
        }
      `,
      { query: "-p", first: 20 },
    );

    expect(result.errors).toBeUndefined();
    const ids = (result.data?.repositories.nodes ?? []).map((n) => n.rowId);
    expect(ids).toContain(seeded.repoBPrivate.id);
    expect(ids).toContain(seeded.repoAPublic.id);
    expect(ids).not.toContain(seeded.repoAPrivate.id);
  });
});
