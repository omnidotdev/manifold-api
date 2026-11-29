/**
 * @file The registry token broker's database side: provision the namespace,
 * the repository a push token writes, and the token itself. A shared
 * repository is looked up, never provisioned.
 */

import { and, eq } from "drizzle-orm";

import { generateApiToken } from "lib/auth/token";
import { enforcePrivateRepoLimit } from "lib/billing";
import { apiTokenTable, namespaceTable, repositoryTable } from "lib/db/schema";
import logAuditEvent from "lib/logging/logAuditEvent";
import { brokerCreator } from "./authenticate";

import type dbPool from "lib/db/dbPool";
import type { RegistryTokenBroker } from "./config";
import type { BrokerTokenPlan } from "./decide";

type Db = typeof dbPool;

/** A brokered token, as returned to the broker (the plaintext only once) */
interface BrokeredToken {
  token: {
    id: string;
    prefix: string;
    namespace: string;
    repository: string | null;
    scope: string;
    /** RFC 3339 */
    expiresAt: string;
  };
  plaintextToken: string;
}

type MintResult =
  | ({ ok: true } & BrokeredToken)
  | { ok: false; status: number; error: string; body?: unknown };

/**
 * The namespace `name`, created for the broker's organization when it does not
 * exist yet. A namespace that exists under any other organization (or none) is
 * never adopted: null
 */
const ensureNamespace = async (
  db: Db,
  broker: RegistryTokenBroker,
  name: string,
) => {
  await db
    .insert(namespaceTable)
    .values({
      name,
      organizationId: broker.organizationId,
      description: `Provisioned by ${brokerCreator(broker)}`,
    })
    .onConflictDoNothing();
  const [namespace] = await db
    .select()
    .from(namespaceTable)
    .where(eq(namespaceTable.name, name))
    .limit(1);
  if (!namespace || namespace.organizationId !== broker.organizationId) {
    return null;
  }
  return namespace;
};

/**
 * The private container repository `name` in `namespaceId`, created when it
 * does not exist yet (within the organization's private repository limit)
 */
const ensureRepository = async (
  db: Db,
  namespaceId: string,
  organizationId: string,
  name: string,
): Promise<
  { id: string } | { limitError: { status: number; body: unknown } } | null
> => {
  const find = async () =>
    (
      await db
        .select({ id: repositoryTable.id })
        .from(repositoryTable)
        .where(
          and(
            eq(repositoryTable.namespaceId, namespaceId),
            eq(repositoryTable.name, name),
          ),
        )
        .limit(1)
    )[0];

  const existing = await find();
  if (existing) return existing;

  const limitError = await enforcePrivateRepoLimit(organizationId);
  if (limitError) return { limitError };

  await db
    .insert(repositoryTable)
    .values({ namespaceId, name, artifactType: "container", isPublic: false })
    .onConflictDoNothing();
  return (await find()) ?? null;
};

/**
 * The shared repository `repository` in namespace `namespace`, with the
 * organization owning that namespace (null for none), or undefined when it
 * does not exist
 */
const findSharedRepository = async (
  db: Db,
  namespace: string,
  repository: string,
) =>
  (
    await db
      .select({
        namespaceId: namespaceTable.id,
        organizationId: namespaceTable.organizationId,
        repositoryId: repositoryTable.id,
      })
      .from(repositoryTable)
      .innerJoin(
        namespaceTable,
        eq(repositoryTable.namespaceId, namespaceTable.id),
      )
      .where(
        and(
          eq(namespaceTable.name, namespace),
          eq(repositoryTable.name, repository),
        ),
      )
      .limit(1)
  )[0];

type Target =
  | { ok: true; namespaceId: string; repositoryId: string | null }
  | { ok: false; status: number; error: string; body?: unknown };

/**
 * The namespace and repository a plan's token is scoped to. A shared
 * repository must exist in a namespace of the broker's organization; anything
 * else is provisioned for the broker's organization on first use
 */
const resolveTarget = async (
  db: Db,
  broker: RegistryTokenBroker,
  plan: BrokerTokenPlan,
): Promise<Target> => {
  if (plan.shared && plan.repository !== null) {
    const shared = await findSharedRepository(
      db,
      plan.namespace,
      plan.repository,
    );
    if (!shared) {
      return { ok: false, status: 404, error: "Shared repository not found" };
    }
    if (shared.organizationId !== broker.organizationId) {
      return {
        ok: false,
        status: 409,
        error: "Shared repository is not managed by this broker",
      };
    }
    return {
      ok: true,
      namespaceId: shared.namespaceId,
      repositoryId: shared.repositoryId,
    };
  }

  const namespace = await ensureNamespace(db, broker, plan.namespace);
  if (!namespace) {
    return {
      ok: false,
      status: 409,
      error: "Namespace exists and is not managed by this broker",
    };
  }
  if (plan.repository === null) {
    return { ok: true, namespaceId: namespace.id, repositoryId: null };
  }

  const repository = await ensureRepository(
    db,
    namespace.id,
    broker.organizationId,
    plan.repository,
  );
  if (!repository) {
    return { ok: false, status: 500, error: "Could not create repository" };
  }
  if ("limitError" in repository) {
    return {
      ok: false,
      status: repository.limitError.status,
      error: "Private repository limit reached",
      body: repository.limitError.body,
    };
  }
  return { ok: true, namespaceId: namespace.id, repositoryId: repository.id };
};

/**
 * Carry out a validated plan: provision what it needs and mint the token.
 *
 * Every token is stamped `createdBy: broker:<subject>`, expires, and is logged
 * to the audit trail (never its plaintext)
 */
export const mintBrokeredToken = async (
  db: Db,
  broker: RegistryTokenBroker,
  plan: BrokerTokenPlan,
): Promise<MintResult> => {
  const target = await resolveTarget(db, broker, plan);
  if (!target.ok) return target;

  const generated = generateApiToken();
  const expiresAt = new Date(Date.now() + plan.ttlSeconds * 1000).toISOString();

  const [created] = await db
    .insert(apiTokenTable)
    .values({
      name: plan.name,
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      namespaceId: target.namespaceId,
      repositoryId: target.repositoryId,
      scope: plan.scope,
      createdBy: brokerCreator(broker),
      description: "Minted by the registry token broker",
      expiresAt,
    })
    .returning({
      id: apiTokenTable.id,
      prefix: apiTokenTable.tokenPrefix,
      scope: apiTokenTable.scope,
    });

  void logAuditEvent(
    {
      organizationId: broker.organizationId,
      userId: brokerCreator(broker),
    },
    {
      action: "registry.token.brokered",
      resource: "api_token",
      resourceId: created.id,
      details: {
        namespace: plan.namespace,
        repository: plan.repository,
        shared: plan.shared,
        scope: plan.scope,
        expiresAt,
        name: plan.name,
      },
    },
  );

  return {
    ok: true,
    token: {
      id: created.id,
      prefix: created.prefix,
      namespace: plan.namespace,
      repository: plan.repository,
      scope: created.scope,
      // The instant stored, as RFC 3339 (the column reads back in Postgres's
      // own text format)
      expiresAt,
    },
    plaintextToken: generated.plaintext,
  };
};

/**
 * Revoke a token this broker minted. A token minted by anyone else (another
 * broker, a user, trusted publishing) is not found
 */
export const revokeBrokeredToken = async (
  db: Db,
  broker: RegistryTokenBroker,
  tokenId: string,
): Promise<boolean> => {
  const [revoked] = await db
    .update(apiTokenTable)
    .set({ isActive: false, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(apiTokenTable.id, tokenId),
        eq(apiTokenTable.createdBy, brokerCreator(broker)),
      ),
    )
    .returning({ id: apiTokenTable.id });

  if (!revoked) return false;

  void logAuditEvent(
    {
      organizationId: broker.organizationId,
      userId: brokerCreator(broker),
    },
    {
      action: "registry.token.revoked",
      resource: "api_token",
      resourceId: revoked.id,
    },
  );
  return true;
};
