import { describe, expect, it } from "bun:test";

import {
  createEntitlementsResolver,
  getLimit,
  getTier,
  isAllowed,
  isFeatureEnabled,
} from "./resolve";

import type { EntitlementsResponse } from "@omnidotdev/providers";

// Values are typed as strings by the shared billing type, but Aether sends raw
// JSON, so tests feed both shapes
const plan = (
  values: Record<string, string | number | boolean>,
): EntitlementsResponse => ({
  billingAccountId: "ba-1",
  entityType: "organization",
  entityId: "org-1",
  entitlementVersion: 1,
  entitlements: Object.entries(values).map(([featureKey, value]) => ({
    id: featureKey,
    productId: "manifold",
    featureKey,
    value: value as string,
    source: "plan",
    validFrom: "2026-01-01T00:00:00Z",
    validUntil: null,
  })),
});

const FREE_STORAGE = 2_147_483_648;

describe("createEntitlementsResolver", () => {
  it("returns null only when billing is not configured (self-hosted)", async () => {
    const resolve = createEntitlementsResolver(undefined);

    expect(await resolve("org-1")).toBeNull();
    expect(getLimit(await resolve("org-1"), "max_storage_bytes")).toBe(-1);
  });

  it("treats a missing billing account as the free tier, not unlimited", async () => {
    const resolve = createEntitlementsResolver({
      getEntitlementsResult: async () => ({ status: "not_found" }),
    });

    const entitlements = await resolve("org-1");
    expect(getLimit(entitlements, "max_storage_bytes")).toBe(FREE_STORAGE);
    expect(getLimit(entitlements, "max_private_repos")).toBe(3);
    expect(getTier(entitlements)).toBe("free");
  });

  it("keeps the last known plan during an outage, else the free tier", async () => {
    let up = true;
    const pro = plan({ tier: "pro", max_storage_bytes: "107374182400" });
    const resolve = createEntitlementsResolver({
      getEntitlementsResult: async () =>
        up
          ? { status: "success", data: pro }
          : { status: "unavailable", error: "down" },
    });

    expect(await resolve("org-1")).toBe(pro);
    up = false;
    expect(await resolve("org-1")).toBe(pro);
    expect(getLimit(await resolve("org-2"), "max_storage_bytes")).toBe(
      FREE_STORAGE,
    );
  });

  it("treats a thrown billing call as unavailable", async () => {
    const resolve = createEntitlementsResolver({
      getEntitlementsResult: async () => {
        throw new Error("boom");
      },
    });

    expect(getLimit(await resolve("org-1"), "max_webhooks")).toBe(2);
  });

  it("holds an org-less namespace to the free tier when billing is on", async () => {
    const resolve = createEntitlementsResolver({
      getEntitlementsResult: async () => {
        throw new Error("must not be called");
      },
    });

    expect(getLimit(await resolve(null), "max_storage_bytes")).toBe(
      FREE_STORAGE,
    );
  });
});

describe("getLimit", () => {
  it("returns explicit plan values, including explicit unlimited", () => {
    expect(getLimit(plan({ max_api_tokens: "50" }), "max_api_tokens")).toBe(50);
    expect(getLimit(plan({ max_webhooks: "-1" }), "max_webhooks")).toBe(-1);
    expect(getLimit(plan({ max_webhooks: "unlimited" }), "max_webhooks")).toBe(
      -1,
    );
  });

  it("never turns an unparseable value into unlimited", () => {
    expect(
      getLimit(plan({ max_storage_bytes: "lots" }), "max_storage_bytes"),
    ).toBe(FREE_STORAGE);
    expect(getLimit(plan({ max_webhooks: "" }), "max_webhooks")).toBe(2);
    expect(getLimit(plan({ max_webhooks: "-3" }), "max_webhooks")).toBe(2);
  });

  it("uses the tier's catalog value when a key is missing", () => {
    expect(getLimit(plan({ tier: "pro" }), "max_webhooks")).toBe(25);
    expect(getLimit(plan({ tier: "team" }), "max_webhooks")).toBe(-1);
    expect(getLimit(plan({ tier: "team" }), "max_api_tokens")).toBe(250);
  });

  it("closes an unknown key", () => {
    expect(getLimit(plan({}), "max_unknown")).toBe(0);
  });
});

describe("isAllowed and isFeatureEnabled", () => {
  it("apply the resolved limit", () => {
    const free = plan({ tier: "free" });

    expect(isAllowed(free, "max_private_repos", 2)).toBe(true);
    expect(isAllowed(free, "max_private_repos", 3)).toBe(false);
    expect(isAllowed(null, "max_private_repos", 1_000)).toBe(true);
    expect(isFeatureEnabled(free, "sso_enabled")).toBe(false);
    expect(isFeatureEnabled(plan({ sso_enabled: "true" }), "sso_enabled")).toBe(
      true,
    );
    expect(isFeatureEnabled(null, "sso_enabled")).toBe(true);
  });

  it("treats an unknown tier name as free", () => {
    expect(getTier(plan({ tier: "platinum" }))).toBe("free");
  });
});

describe("numeric entitlement values (the shape Aether sends)", () => {
  const team = plan({
    tier: "team",
    max_storage_bytes: 107374182400,
    max_private_repos: -1,
    max_webhooks: 0,
    sso_enabled: 1,
    audit_logs: true,
  });

  it("reads numeric limits without throwing", () => {
    expect(getLimit(team, "max_storage_bytes")).toBe(107374182400);
    expect(getLimit(team, "max_private_repos")).toBe(-1);
    expect(getLimit(team, "max_webhooks")).toBe(0);
    expect(getTier(team)).toBe("team");
  });

  it("reads numeric and boolean feature flags", () => {
    expect(isFeatureEnabled(team, "sso_enabled")).toBe(true);
    expect(isFeatureEnabled(team, "audit_logs")).toBe(true);
    expect(isAllowed(team, "max_private_repos", 1000)).toBe(true);
  });

  it("falls back to the tier default for a value it cannot trust", () => {
    const odd = plan({ tier: "free", max_private_repos: -7 });
    expect(getLimit(odd, "max_private_repos")).toBe(3);
  });
});
