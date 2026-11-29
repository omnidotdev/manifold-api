import { and, count, eq, gt, isNull, or, sum } from "drizzle-orm";

import { billingExemptOrganizationIds } from "lib/config/env.config";
import { dbPool } from "lib/db";
import {
  apiTokenTable,
  artifactTable,
  namespaceTable,
  repositoryTable,
  webhookTable,
} from "lib/db/schema";
import { limitExceeded } from "./errors";
import { getLimit, getTier, resolveEntitlements } from "./resolve";
import { checkUsage } from "./usageClient";

type Db = typeof dbPool;
type ResolveEntitlements = typeof resolveEntitlements;

/**
 * Whether an organization is exempt from plan-limit enforcement
 * (`BILLING_EXEMPT_ORGANIZATION_IDS`). The platform org owns every fleet image,
 * so a hard 402 on its pulls or pushes would stall every deploy. Its usage is
 * still metered; only the block is skipped
 */
export const isBillingExempt = (
  orgId: string,
  exempt: readonly string[] = billingExemptOrganizationIds,
): boolean => exempt.includes(orgId);

/**
 * Enforce a metered usage limit for an organization.
 *
 * Returns a ready-to-send `{ status, body }` (402 Payment Required) when the org
 * is over its limit for `meterKey` -- counting `additionalUsage` units about to
 * be consumed -- or `null` to proceed. A no-op when billing is not configured
 * (`checkUsage` returns null), so self-hosted / unconfigured deployments are
 * never gated. `resolveEntitlements` is only fetched on the over-limit path.
 */
export const enforceUsageLimit = async (
  orgId: string,
  meterKey: string,
  label: string,
  additionalUsage?: number,
): Promise<{ status: number; body: unknown } | null> => {
  if (isBillingExempt(orgId)) return null;
  const check = await checkUsage(
    "organization",
    orgId,
    meterKey,
    additionalUsage,
  );
  if (!check || check.withinLimit) return null;
  const tier = getTier(await resolveEntitlements(orgId));
  return limitExceeded(label, check.value, check.limit ?? 0, tier);
};

/**
 * Enforce the `max_private_repos` count limit before a NEW private repository is
 * created for an org. Returns a 402 `{ status, body }` when the org already has
 * as many private repos as its tier allows, or null to proceed. No-op when
 * billing is unconfigured or the limit is unlimited (`getLimit` returns -1).
 */
export const enforcePrivateRepoLimit = async (
  orgId: string,
): Promise<{ status: number; body: unknown } | null> => {
  if (isBillingExempt(orgId)) return null;
  const entitlements = await resolveEntitlements(orgId);
  const limit = getLimit(entitlements, "max_private_repos");
  if (limit === -1) return null;

  const [row] = await dbPool
    .select({ count: count() })
    .from(repositoryTable)
    .innerJoin(
      namespaceTable,
      eq(repositoryTable.namespaceId, namespaceTable.id),
    )
    .where(
      and(
        eq(namespaceTable.organizationId, orgId),
        eq(repositoryTable.isPublic, false),
      ),
    );
  const current = row?.count ?? 0;
  if (current >= limit) {
    return limitExceeded(
      "Private repositories",
      current,
      limit,
      getTier(entitlements),
    );
  }
  return null;
};

/**
 * Enforce the `max_api_tokens` count limit before a NEW API token is created.
 *
 * `max_api_tokens` is an ORGANIZATION limit, so the count spans every namespace
 * the org owns (the previous inline check in the tokens route counted a single
 * namespace, letting a user exceed the org limit by spreading tokens across
 * namespaces). Expired tokens are excluded so short-lived OIDC publish tokens
 * do not consume a persistent slot. `db` and `resolve` are injectable for
 * deterministic tests; defaults are the real pool and resolver. Returns a 402
 * `{ status, body }` when over the limit, or null to proceed.
 */
export const enforceApiTokenLimit = async (
  orgId: string,
  {
    db = dbPool,
    resolve = resolveEntitlements,
    exempt = billingExemptOrganizationIds,
  }: {
    db?: Db;
    resolve?: ResolveEntitlements;
    exempt?: readonly string[];
  } = {},
): Promise<{ status: number; body: unknown } | null> => {
  if (isBillingExempt(orgId, exempt)) return null;
  const entitlements = await resolve(orgId);
  const limit = getLimit(entitlements, "max_api_tokens");
  if (limit === -1) return null;

  const now = new Date().toISOString();
  const [row] = await db
    .select({ count: count() })
    .from(apiTokenTable)
    .innerJoin(namespaceTable, eq(apiTokenTable.namespaceId, namespaceTable.id))
    .where(
      and(
        eq(namespaceTable.organizationId, orgId),
        eq(apiTokenTable.isActive, true),
        or(isNull(apiTokenTable.expiresAt), gt(apiTokenTable.expiresAt, now)),
      ),
    );
  const current = row?.count ?? 0;
  if (current >= limit) {
    return limitExceeded("API tokens", current, limit, getTier(entitlements));
  }
  return null;
};

/**
 * Enforce the `max_webhooks` count limit before a NEW webhook is created.
 *
 * `max_webhooks` is an ORGANIZATION limit. A no-op when billing is unconfigured
 * or the tier is unlimited (-1). Returns a 402 `{ status, body }` when over the
 * limit, or null to proceed.
 */
export const enforceWebhookLimit = async (
  orgId: string,
  {
    db = dbPool,
    resolve = resolveEntitlements,
    exempt = billingExemptOrganizationIds,
  }: {
    db?: Db;
    resolve?: ResolveEntitlements;
    exempt?: readonly string[];
  } = {},
): Promise<{ status: number; body: unknown } | null> => {
  if (isBillingExempt(orgId, exempt)) return null;
  const entitlements = await resolve(orgId);
  const limit = getLimit(entitlements, "max_webhooks");
  if (limit === -1) return null;

  const [row] = await db
    .select({ count: count() })
    .from(webhookTable)
    .where(eq(webhookTable.organizationId, orgId));
  const current = row?.count ?? 0;
  if (current >= limit) {
    return limitExceeded("Webhooks", current, limit, getTier(entitlements));
  }
  return null;
};

/**
 * Current bytes an org STORES: the sum of sizes over the DISTINCT digests held
 * across all of the org's repositories. Blob/manifest content is
 * content-addressed and de-duplicated by digest, so a digest copied into several
 * of the org's repos is counted once (mirrors the metering model in
 * lib/oci/storageMetering).
 */
const orgStoredBytes = async (orgId: string, db: Db): Promise<number> => {
  const distinctDigests = db
    .selectDistinct({ digest: artifactTable.digest, size: artifactTable.size })
    .from(artifactTable)
    .innerJoin(
      repositoryTable,
      eq(artifactTable.repositoryId, repositoryTable.id),
    )
    .innerJoin(
      namespaceTable,
      eq(repositoryTable.namespaceId, namespaceTable.id),
    )
    .where(eq(namespaceTable.organizationId, orgId))
    .as("distinct_digests");

  const [row] = await db
    .select({ total: sum(distinctDigests.size) })
    .from(distinctDigests);
  return Number(row?.total ?? 0);
};

/** Storage headroom for an org with a finite storage cap */
export interface StorageAllowance {
  /** Tier storage cap in bytes */
  limit: number;
  /** Bytes the org stores now */
  current: number;
  /** Bytes still accepted before the cap (never negative) */
  remaining: number;
  /** Tier name, for the limit-exceeded response */
  tier: string;
}

type StorageDeps = {
  db?: Db;
  resolve?: ResolveEntitlements;
  exempt?: readonly string[];
};

/**
 * Resolve how many more bytes an org may store. Returns `null` when there is no
 * cap to enforce (billing exempt, billing unconfigured, or an unlimited tier),
 * so streaming upload paths can bound the bytes they accept as they arrive
 */
export const getStorageAllowance = async (
  orgId: string,
  {
    db = dbPool,
    resolve = resolveEntitlements,
    exempt = billingExemptOrganizationIds,
  }: StorageDeps = {},
): Promise<StorageAllowance | null> => {
  if (isBillingExempt(orgId, exempt)) return null;
  const entitlements = await resolve(orgId);
  const limit = getLimit(entitlements, "max_storage_bytes");
  if (limit === -1) return null;

  const current = await orgStoredBytes(orgId, db);
  return {
    limit,
    current,
    remaining: Math.max(0, limit - current),
    tier: getTier(entitlements),
  };
};

/** The 402 response for an upload that does not fit in the storage cap */
export const storageLimitExceeded = (allowance: StorageAllowance) =>
  limitExceeded("Storage", allowance.current, allowance.limit, allowance.tier);

/**
 * Enforce the `max_storage_bytes` gauge limit before accepting a push of
 * `incomingBytes`. Returns a 402 `{ status, body }` when the org's current
 * stored bytes plus the incoming push would exceed its tier's storage cap, or
 * null to proceed. No-op when billing is unconfigured or the limit is unlimited
 * (`getLimit` returns -1).
 *
 * Storage is a GAUGE (current bytes held), so it is enforced here against the
 * entitlement + the org's own content-addressed artifact rows, not through the
 * Aether usage-meter check path (Aether models usage meters as periodically
 * reset counters, which would corrupt a storage gauge). Manifold has no overage
 * billing, so the tier cap is a hard limit on every tier.
 */
export const enforceStorageLimit = async (
  orgId: string,
  incomingBytes: number,
  deps: StorageDeps = {},
): Promise<{ status: number; body: unknown } | null> => {
  const allowance = await getStorageAllowance(orgId, deps);
  if (!allowance) return null;

  // At the cap nothing fits, not even an upload of unknown size
  if (allowance.remaining === 0 || incomingBytes > allowance.remaining) {
    return storageLimitExceeded(allowance);
  }
  return null;
};
