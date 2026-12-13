import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import createMutationScopePlugin from "lib/graphql/plugins/mutationScope.plugin";
import {
  artifactTable,
  namespaceTable,
  repositoryTable,
  tagTable,
} from "lib/db/schema";
import { artifactFactory } from "test/factories/artifact.factory";
import { namespaceFactory } from "test/factories/namespace.factory";
import { repositoryFactory } from "test/factories/repository.factory";
import { createTestGraphQLClient } from "test/util/graphqlClient";

import type { ContextObserver } from "lib/graphql/createGraphqlContext";

const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const getTestDb = () => globalThis.__TEST_DATABASE__;

const orgBMember: ContextObserver = {
  id: "user-b",
  name: "B User",
  organizations: [ORG_B],
};

const guardedClient = (observer: ContextObserver) => {
  const { pool, db } = getTestDb();
  return createTestGraphQLClient({
    pool,
    db,
    observer,
    plugins: [createMutationScopePlugin()],
  });
};

/** A mock Warden authz provider that allows or denies every permission check. */
const mockAuthz = (allow: boolean) => ({
  checkPermission: () => Promise.resolve(allow),
});

/** Guarded client with an injected Warden authz provider (for role checks). */
const roleGatedClient = (observer: ContextObserver, allow: boolean) => {
  const { pool, db } = getTestDb();
  return createTestGraphQLClient({
    pool,
    db,
    observer,
    plugins: [createMutationScopePlugin({ authz: mockAuthz(allow) })],
  });
};

const seed = async () => {
  const { db } = getTestDb();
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
  return { nsA, nsB, repoAPrivate };
};

describe("GraphQL mutation isolation (integrity)", () => {
  beforeEach(async () => {
    const { db } = getTestDb();
    await db.execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, api_token, namespace CASCADE`,
    );
  });

  test("cannot delete another org's repository", async () => {
    const { repoAPrivate } = await seed();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: DeleteRepositoryInput!) {
          deleteRepository(input: $input) { repository { rowId } }
        }
      `,
      { input: { rowId: repoAPrivate.id } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoAPrivate.id));
    expect(row).toBeDefined();
  });

  test("cannot update another org's repository", async () => {
    const { repoAPrivate } = await seed();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: UpdateRepositoryInput!) {
          updateRepository(input: $input) { repository { rowId } }
        }
      `,
      { input: { rowId: repoAPrivate.id, patch: { description: "pwned" } } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoAPrivate.id));
    expect(row?.description).not.toBe("pwned");
  });

  test("cannot create a repository under another org's namespace", async () => {
    const { nsA } = await seed();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: CreateRepositoryInput!) {
          createRepository(input: $input) { repository { rowId } }
        }
      `,
      {
        input: {
          repository: {
            namespaceId: nsA.id,
            name: "evil-in-a",
            artifactType: "oci",
            isPublic: false,
          },
        },
      },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(
        and(
          eq(repositoryTable.namespaceId, nsA.id),
          eq(repositoryTable.name, "evil-in-a"),
        ),
      );
    expect(row).toBeUndefined();
  });

  test("CAN create a repository under the caller's own namespace", async () => {
    const { nsB } = await seed();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: CreateRepositoryInput!) {
          createRepository(input: $input) { repository { rowId name } }
        }
      `,
      {
        input: {
          repository: {
            namespaceId: nsB.id,
            name: "good-in-b",
            artifactType: "oci",
            isPublic: false,
          },
        },
      },
    );

    expect(result.errors).toBeUndefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(
        and(
          eq(repositoryTable.namespaceId, nsB.id),
          eq(repositoryTable.name, "good-in-b"),
        ),
      );
    expect(row).toBeDefined();
  });

  test("cannot create a namespace with no organization (orphan)", async () => {
    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: CreateNamespaceInput!) {
          createNamespace(input: $input) { namespace { rowId } }
        }
      `,
      { input: { namespace: { name: "orphan-ns" } } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "orphan-ns"));
    expect(row).toBeUndefined();
  });

  test("cannot claim a reserved namespace name", async () => {
    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: CreateNamespaceInput!) {
          createNamespace(input: $input) { namespace { rowId } }
        }
      `,
      { input: { namespace: { name: "admin", organizationId: ORG_B } } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "admin"));
    expect(row).toBeUndefined();
  });

  test("cannot claim a name under a reserved platform prefix", async () => {
    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: CreateNamespaceInput!) {
          createNamespace(input: $input) { namespace { rowId } }
        }
      `,
      {
        input: {
          namespace: { name: "fractal-matterforge", organizationId: ORG_B },
        },
      },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "fractal-matterforge"));
    expect(row).toBeUndefined();
  });

  test("cannot rename a namespace onto a reserved name", async () => {
    const { nsB } = await seed();

    for (const [mutation, input] of [
      [
        /* GraphQL */ `
          mutation ($input: UpdateNamespaceInput!) {
            updateNamespace(input: $input) { namespace { rowId } }
          }
        `,
        { rowId: nsB.id, patch: { name: "fractal-core" } },
      ],
      [
        /* GraphQL */ `
          mutation ($input: UpdateNamespaceByNameInput!) {
            updateNamespaceByName(input: $input) { namespace { rowId } }
          }
        `,
        { name: "org-b-ns", patch: { name: "omni" } },
      ],
    ] as const) {
      const result = await guardedClient(orgBMember).execute(mutation, {
        input,
      });
      expect(result.errors).toBeDefined();
    }

    const [row] = await getTestDb()
      .db.select()
      .from(namespaceTable)
      .where(eq(namespaceTable.id, nsB.id));
    expect(row?.name).toBe("org-b-ns");
  });

  test("a patch repeating a reserved current name still applies", async () => {
    const { db } = getTestDb();
    const ns = await namespaceFactory.create(db, {
      name: "fractal",
      organizationId: ORG_B,
    });

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: UpdateNamespaceInput!) {
          updateNamespace(input: $input) { namespace { rowId } }
        }
      `,
      {
        input: {
          rowId: ns.id,
          patch: { name: "fractal", description: "platform images" },
        },
      },
    );

    expect(result.errors).toBeUndefined();
    const [row] = await db
      .select()
      .from(namespaceTable)
      .where(eq(namespaceTable.id, ns.id));
    expect(row?.description).toBe("platform images");
  });

  test("CAN create a namespace in the caller's own org", async () => {
    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: CreateNamespaceInput!) {
          createNamespace(input: $input) { namespace { rowId name } }
        }
      `,
      { input: { namespace: { name: "b-ns", organizationId: ORG_B } } },
    );

    expect(result.errors).toBeUndefined();
    const [row] = await getTestDb()
      .db.select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "b-ns"));
    expect(row).toBeDefined();
  });

  test("cannot delete another org's artifact", async () => {
    const { db } = getTestDb();
    const { repoAPrivate } = await seed();
    const artifact = await artifactFactory.create(db, {
      repositoryId: repoAPrivate.id,
    });

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: DeleteArtifactInput!) {
          deleteArtifact(input: $input) { artifact { rowId } }
        }
      `,
      { input: { rowId: artifact.id } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await db
      .select()
      .from(artifactTable)
      .where(eq(artifactTable.id, artifact.id));
    expect(row).toBeDefined();
  });

  test("cannot delete another org's tag", async () => {
    const { db } = getTestDb();
    const { repoAPrivate } = await seed();
    const artifact = await artifactFactory.create(db, {
      repositoryId: repoAPrivate.id,
    });
    const [tag] = await db
      .insert(tagTable)
      .values({
        repositoryId: repoAPrivate.id,
        artifactId: artifact.id,
        name: "latest",
      })
      .returning();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: DeleteTagInput!) {
          deleteTag(input: $input) { tag { rowId } }
        }
      `,
      { input: { rowId: tag.id } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await db
      .select()
      .from(tagTable)
      .where(eq(tagTable.id, tag.id));
    expect(row).toBeDefined();
  });

  test("denies a scoped mutation with no explicit resolver (fail closed)", async () => {
    await seed();

    // updateRepositoryById (the node-id variant) is a scoped-entity mutation
    // with no target resolver; it must be rejected rather than silently allowed
    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: UpdateRepositoryByIdInput!) {
          updateRepositoryById(input: $input) { repository { rowId } }
        }
      `,
      { input: { id: "any-node-id", patch: { description: "pwned" } } },
    );

    expect(result.errors).toBeDefined();
    expect(result.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });

  const DELETE_REPO = /* GraphQL */ `
    mutation ($input: DeleteRepositoryInput!) {
      deleteRepository(input: $input) { repository { rowId } }
    }
  `;

  test("Warden: denies a sensitive org mutation when the member lacks admin/owner", async () => {
    const { nsB } = await seed();
    const repoB = await repositoryFactory.create(getTestDb().db, {
      namespaceId: nsB.id,
      name: "b-repo",
      isPublic: false,
    });

    // org-B member, but Warden denies the admin/owner role
    const result = await roleGatedClient(orgBMember, false).execute(DELETE_REPO, {
      input: { rowId: repoB.id },
    });

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoB.id));
    expect(row).toBeDefined(); // not deleted
  });

  test("Warden: allows a sensitive org mutation when the member has admin/owner", async () => {
    const { nsB } = await seed();
    const repoB = await repositoryFactory.create(getTestDb().db, {
      namespaceId: nsB.id,
      name: "b-repo2",
      isPublic: false,
    });

    // org-B member, and Warden grants the admin role
    const result = await roleGatedClient(orgBMember, true).execute(DELETE_REPO, {
      input: { rowId: repoB.id },
    });

    expect(result.errors).toBeUndefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoB.id));
    expect(row).toBeUndefined(); // deleted
  });

  test("cannot bypass the guard with an inline input literal", async () => {
    const { repoAPrivate } = await seed();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation {
          updateRepository(
            input: { rowId: "${repoAPrivate.id}", patch: { description: "pwned" } }
          ) { repository { rowId } }
        }
      `,
      {},
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoAPrivate.id));
    expect(row?.description).not.toBe("pwned");
  });

  test("cannot bypass the guard with a renamed variable or a second aliased field", async () => {
    const { nsB, repoAPrivate } = await seed();
    const repoB = await repositoryFactory.create(getTestDb().db, {
      namespaceId: nsB.id,
      name: "b-own",
      isPublic: false,
    });

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: DeleteRepositoryInput!, $other: DeleteRepositoryInput!) {
          mine: deleteRepository(input: $input) { repository { rowId } }
          theirs: deleteRepository(input: $other) { repository { rowId } }
        }
      `,
      { input: { rowId: repoB.id }, other: { rowId: repoAPrivate.id } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoAPrivate.id));
    expect(row).toBeDefined();
  });

  test("cannot move an own repository into another org's namespace", async () => {
    const { nsA, nsB } = await seed();
    const repoB = await repositoryFactory.create(getTestDb().db, {
      namespaceId: nsB.id,
      name: "b-mover",
      isPublic: false,
    });

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: UpdateRepositoryInput!) {
          updateRepository(input: $input) { repository { rowId } }
        }
      `,
      { input: { rowId: repoB.id, patch: { namespaceId: nsA.id } } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoB.id));
    expect(row?.namespaceId).toBe(nsB.id);
  });

  test("cannot hand an own namespace to another organization", async () => {
    const { nsB } = await seed();

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: UpdateNamespaceInput!) {
          updateNamespace(input: $input) { namespace { rowId } }
        }
      `,
      { input: { rowId: nsB.id, patch: { organizationId: ORG_A } } },
    );

    expect(result.errors).toBeDefined();
    const [row] = await getTestDb()
      .db.select()
      .from(namespaceTable)
      .where(eq(namespaceTable.id, nsB.id));
    expect(row?.organizationId).toBe(ORG_B);
  });

  describe("moving a namespace between organizations", () => {
    /** A plain member of both orgs, with no admin/owner role in either */
    const memberOfBoth: ContextObserver = {
      id: "user-ab",
      name: "AB User",
      organizations: [ORG_A, ORG_B],
    };

    const UPDATE_NAMESPACE = /* GraphQL */ `
      mutation ($input: UpdateNamespaceInput!) {
        updateNamespace(input: $input) { namespace { rowId } }
      }
    `;

    const UPDATE_NAMESPACE_BY_NAME = /* GraphQL */ `
      mutation ($input: UpdateNamespaceByNameInput!) {
        updateNamespaceByName(input: $input) { namespace { rowId } }
      }
    `;

    const orgOf = async (namespaceId: string) => {
      const [row] = await getTestDb()
        .db.select({ organizationId: namespaceTable.organizationId })
        .from(namespaceTable)
        .where(eq(namespaceTable.id, namespaceId));
      return row?.organizationId;
    };

    test("a non-admin member of both orgs cannot take a namespace and its repositories into another workspace", async () => {
      const { nsA, repoAPrivate } = await seed();

      // Warden denies admin/owner in both orgs: the caller is a plain member
      const client = roleGatedClient(memberOfBoth, false);

      const byId = await client.execute(UPDATE_NAMESPACE, {
        input: { rowId: nsA.id, patch: { organizationId: ORG_B } },
      });
      const byName = await client.execute(UPDATE_NAMESPACE_BY_NAME, {
        input: { name: nsA.name, patch: { organizationId: ORG_B } },
      });

      expect(byId.errors).toBeDefined();
      expect(byName.errors).toBeDefined();
      expect(await orgOf(nsA.id)).toBe(ORG_A);

      // the repository still resolves to the source workspace
      const [repo] = await getTestDb()
        .db.select({ organizationId: namespaceTable.organizationId })
        .from(repositoryTable)
        .innerJoin(
          namespaceTable,
          eq(repositoryTable.namespaceId, namespaceTable.id),
        )
        .where(eq(repositoryTable.id, repoAPrivate.id));
      expect(repo?.organizationId).toBe(ORG_A);
    });

    test("a member of both orgs cannot move a namespace on an ungated instance", async () => {
      const { nsA } = await seed();

      const result = await guardedClient(memberOfBoth).execute(
        UPDATE_NAMESPACE,
        { input: { rowId: nsA.id, patch: { organizationId: ORG_B } } },
      );

      expect(result.errors).toBeDefined();
      expect(await orgOf(nsA.id)).toBe(ORG_A);
    });

    test("an admin of both orgs cannot move a namespace either (no product flow)", async () => {
      const { nsA } = await seed();

      const result = await roleGatedClient(memberOfBoth, true).execute(
        UPDATE_NAMESPACE,
        { input: { rowId: nsA.id, patch: { organizationId: ORG_B } } },
      );

      expect(result.errors).toBeDefined();
      expect(await orgOf(nsA.id)).toBe(ORG_A);
    });

    test("the namespace patch does not accept an owning organization", async () => {
      const result = await guardedClient(orgBMember).execute<{
        __type: { inputFields: { name: string }[] };
      }>(
        /* GraphQL */ `
          { __type(name: "NamespacePatch") { inputFields { name } } }
        `,
        {},
      );

      const fields = result.data?.__type.inputFields.map((f) => f.name);
      expect(fields).toContain("description");
      expect(fields).not.toContain("organizationId");
    });

    test("a member CAN still edit a namespace's description", async () => {
      const { nsB } = await seed();

      const result = await guardedClient(orgBMember).execute(
        UPDATE_NAMESPACE,
        { input: { rowId: nsB.id, patch: { description: "still editable" } } },
      );

      expect(result.errors).toBeUndefined();
      const [row] = await getTestDb()
        .db.select()
        .from(namespaceTable)
        .where(eq(namespaceTable.id, nsB.id));
      expect(row?.description).toBe("still editable");
      expect(row?.organizationId).toBe(ORG_B);
    });
  });

  test("CAN edit an own repository without moving it", async () => {
    const { nsB } = await seed();
    const repoB = await repositoryFactory.create(getTestDb().db, {
      namespaceId: nsB.id,
      name: "b-edit",
      isPublic: false,
    });

    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        mutation ($input: UpdateRepositoryInput!) {
          updateRepository(input: $input) { repository { rowId } }
        }
      `,
      {
        input: {
          rowId: repoB.id,
          patch: { description: "updated", namespaceId: nsB.id },
        },
      },
    );

    expect(result.errors).toBeUndefined();
    const [row] = await getTestDb()
      .db.select()
      .from(repositoryTable)
      .where(eq(repositoryTable.id, repoB.id));
    expect(row?.description).toBe("updated");
  });

  test("registry trust and catalog tables have no GraphQL mutations", async () => {
    const result = await guardedClient(orgBMember).execute(
      /* GraphQL */ `
        { __schema { mutationType { fields { name } } } }
      `,
      {},
    );
    const names = (
      result.data as {
        __schema: { mutationType: { fields: { name: string }[] } };
      }
    ).__schema.mutationType.fields.map((f) => f.name);

    for (const entity of [
      "TrustedPublisher",
      "OidcIssuer",
      "Plugin",
      "FederatedSource",
      "FederatedSkillCache",
      "UploadSession",
      "ApiToken",
      "ScanResult",
      "NpmDistTag",
    ]) {
      expect(names.some((n) => n.endsWith(entity))).toBe(false);
    }
  });
});
