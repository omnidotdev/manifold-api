import { billing } from "lib/providers";

import type {
  BillingProvider,
  EntitlementsResponse,
} from "@omnidotdev/providers";

/** Sentinel for an uncapped limit */
const UNLIMITED = -1;

/** Known plan tiers (anything else resolves to `free`) */
const TIERS = ["free", "pro", "team", "enterprise"] as const;

type Tier = (typeof TIERS)[number];

/**
 * Fallback plan limits, used when a workspace has no billing account (free),
 * when Aether is unreachable and no plan has been seen yet (free), and when a
 * plan's entitlements omit or garble a key (that tier's value).
 *
 * The SSOT is omni-api `planConfigs.ts` (Manifold tiers), which Aether serves
 * as entitlements. Keep these aligned with it
 */
// catalog-snapshot: manifold max_private_repos max_namespaces max_api_tokens max_webhooks max_storage_bytes max_bandwidth_bytes_per_month audit_logs audit_log_export sso_enabled (omni-api planConfigs.ts)
const DEFAULT_LIMITS: Record<string, Partial<Record<Tier, number>>> = {
  max_private_repos: { free: 3, pro: -1, team: -1 },
  max_namespaces: { free: 1, pro: 10, team: -1 },
  max_api_tokens: { free: 5, pro: 50, team: 250 },
  max_webhooks: { free: 2, pro: 25, team: -1 },
  max_storage_bytes: {
    free: 2_147_483_648,
    pro: 107_374_182_400,
    team: 1_099_511_627_776,
  },
  max_bandwidth_bytes_per_month: {
    free: 10_737_418_240,
    pro: 536_870_912_000,
    team: 2_199_023_255_552,
  },
  audit_logs: { free: 0, pro: 0, team: 0 },
  audit_log_export: { free: 0, pro: 0, team: 0 },
  sso_enabled: { free: 0, pro: 0, team: 0 },
};

/**
 * Entitlements standing in for "the free tier": no explicit values, so every
 * limit resolves to its free default
 */
const FREE_TIER: EntitlementsResponse = {
  billingAccountId: "",
  entityType: "organization",
  entityId: "",
  entitlementVersion: 0,
  entitlements: [],
};

/** Upper bound on remembered organizations */
const MAX_REMEMBERED = 10_000;

type EntitlementsSource = Pick<BillingProvider, "getEntitlementsResult">;

/**
 * Build an entitlements resolver with not-found/unavailable semantics:
 *  - `success`: the organization's real plan (remembered as last known good)
 *  - `not_found`: no billing account, which is legitimately the free tier
 *  - `unavailable`: Aether down or erroring, so the last known plan is kept,
 *    falling back to the free tier when none has been seen
 *
 * Never resolves to "unlimited" on an error. Returns `null` only when billing
 * is not configured at all (self-hosted), which callers treat as uncapped
 */
const createEntitlementsResolver = (source: EntitlementsSource | undefined) => {
  const lastKnownGood = new Map<string, EntitlementsResponse>();

  return async (
    organizationId: string | null,
  ): Promise<EntitlementsResponse | null> => {
    if (!source) return null;

    // An org-less namespace has no plan of its own: hold it to the free tier
    if (!organizationId) return FREE_TIER;

    let result: Awaited<ReturnType<BillingProvider["getEntitlementsResult"]>>;

    try {
      result = await source.getEntitlementsResult(
        "organization",
        organizationId,
        "manifold",
      );
    } catch (err) {
      result = {
        status: "unavailable",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.status === "success") {
      lastKnownGood.delete(organizationId);
      lastKnownGood.set(organizationId, result.data);

      if (lastKnownGood.size > MAX_REMEMBERED) {
        const oldest = lastKnownGood.keys().next().value;
        if (oldest !== undefined) lastKnownGood.delete(oldest);
      }

      return result.data;
    }

    if (result.status === "not_found") return FREE_TIER;

    return lastKnownGood.get(organizationId) ?? FREE_TIER;
  };
};

/**
 * Resolve entitlements for a namespace's organization.
 * Returns null only when billing is disabled (self-hosted)
 */
const resolveEntitlements = createEntitlementsResolver(billing);

/**
 * Parse a raw entitlement value. Aether returns values as raw JSON, so a limit
 * arrives as a number (`-1`, `10737418240`); a numeric string, a boolean and
 * the `unlimited` sentinel are accepted too. Returns `null` when absent or
 * unparseable so the caller falls back to the tier default instead of treating
 * it as unlimited
 */
const parseLimitValue = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return limitFromNumber(value);
  if (typeof value !== "string") return null;

  const normalized = value.trim().toLowerCase();

  if (normalized === "") return null;
  if (normalized === "unlimited") return UNLIMITED;
  if (normalized === "true") return 1;
  if (normalized === "false") return 0;

  return limitFromNumber(Number(normalized));
};

/** A numeric limit: `-1` is unlimited, any other negative or non-finite is invalid */
const limitFromNumber = (num: number): number | null => {
  if (!Number.isFinite(num)) return null;
  if (num === UNLIMITED) return UNLIMITED;
  if (num < 0) return null;

  return Math.floor(num);
};

/**
 * Get the current tier name from entitlements
 */
function getTier(entitlements: EntitlementsResponse | null): Tier {
  // Only a string names a tier; any other shape is the free tier
  const raw = entitlements?.entitlements.find(
    (e) => e.featureKey === "tier",
  )?.value;

  return typeof raw === "string" && (TIERS as readonly string[]).includes(raw)
    ? (raw as Tier)
    : "free";
}

/**
 * Get the numeric limit for a feature key.
 *
 * Returns -1 (unlimited) only when billing is disabled (`null` entitlements,
 * self-hosted) or the plan explicitly grants it. A missing or unparseable value
 * resolves to the tier default, then the free default, then `0`
 */
function getLimit(
  entitlements: EntitlementsResponse | null,
  featureKey: string,
): number {
  if (!entitlements) return UNLIMITED;

  const explicit = parseLimitValue(
    entitlements.entitlements.find((e) => e.featureKey === featureKey)?.value,
  );

  if (explicit !== null) return explicit;

  const defaults = DEFAULT_LIMITS[featureKey];

  return defaults?.[getTier(entitlements)] ?? defaults?.free ?? 0;
}

/**
 * Check if the current resource count is within the entitlement limit.
 * Returns true if billing is disabled (self-hosted mode allows everything)
 */
function isAllowed(
  entitlements: EntitlementsResponse | null,
  featureKey: string,
  currentCount: number,
): boolean {
  const limit = getLimit(entitlements, featureKey);

  return limit === UNLIMITED || currentCount < limit;
}

/**
 * Check if a boolean feature is enabled.
 * Returns true if billing is disabled (self-hosted)
 */
function isFeatureEnabled(
  entitlements: EntitlementsResponse | null,
  featureKey: string,
): boolean {
  const value = getLimit(entitlements, featureKey);

  return value === UNLIMITED || value > 0;
}

export {
  createEntitlementsResolver,
  getLimit,
  getTier,
  isAllowed,
  isFeatureEnabled,
  resolveEntitlements,
};
