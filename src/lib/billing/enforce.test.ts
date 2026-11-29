import { describe, expect, it, mock } from "bun:test";

import {
  enforceApiTokenLimit,
  enforceStorageLimit,
  enforceWebhookLimit,
  getStorageAllowance,
  isBillingExempt,
} from "./enforce";

import type { EntitlementsResponse } from "@omnidotdev/providers";

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";

describe("isBillingExempt", () => {
  it("matches only listed organizations", () => {
    expect(isBillingExempt(PLATFORM_ORG, [PLATFORM_ORG])).toBe(true);
    expect(isBillingExempt("some-customer-org", [PLATFORM_ORG])).toBe(false);
    expect(isBillingExempt(PLATFORM_ORG, [])).toBe(false);
  });
});

describe("plan-limit enforcement for an exempt organization", () => {
  // Any resolve or db access means the exemption was not honored
  const resolve = mock(async () => {
    throw new Error("entitlements must not be read for an exempt org");
  });
  // biome-ignore lint/suspicious/noExplicitAny: never touched when exempt
  const db = {} as any;
  const exempt = [PLATFORM_ORG];

  it("never blocks storage, API tokens, or webhooks", async () => {
    expect(
      await enforceStorageLimit(PLATFORM_ORG, 10, { db, resolve, exempt }),
    ).toBeNull();
    expect(
      await enforceApiTokenLimit(PLATFORM_ORG, { db, resolve, exempt }),
    ).toBeNull();
    expect(
      await enforceWebhookLimit(PLATFORM_ORG, { db, resolve, exempt }),
    ).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("storage allowance", () => {
  /** Fake drizzle chain whose stored-bytes sum resolves to `stored` */
  const dbStoring = (stored: number) => {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      as: () => ({ size: "size" }),
    };
    return {
      selectDistinct: () => chain,
      select: () => ({ from: async () => [{ total: String(stored) }] }),
      // biome-ignore lint/suspicious/noExplicitAny: minimal drizzle fake
    } as any;
  };

  const free = async () =>
    ({
      entitlements: [{ featureKey: "tier", value: "free" }],
    }) as unknown as EntitlementsResponse;

  const FREE_STORAGE = 2_147_483_648;

  it("reports the remaining bytes under the tier cap", async () => {
    const allowance = await getStorageAllowance("org-1", {
      db: dbStoring(FREE_STORAGE - 100),
      resolve: free,
      exempt: [],
    });

    expect(allowance).toEqual({
      limit: FREE_STORAGE,
      current: FREE_STORAGE - 100,
      remaining: 100,
      tier: "free",
    });
  });

  it("is null for exempt orgs and self-hosted deployments", async () => {
    expect(
      await getStorageAllowance(PLATFORM_ORG, {
        db: dbStoring(0),
        resolve: free,
        exempt: [PLATFORM_ORG],
      }),
    ).toBeNull();
    expect(
      await getStorageAllowance("org-1", {
        db: dbStoring(0),
        resolve: async () => null,
        exempt: [],
      }),
    ).toBeNull();
  });

  it("refuses an incoming push that does not fit, using its real size", async () => {
    const deps = {
      db: dbStoring(FREE_STORAGE - 100),
      resolve: free,
      exempt: [],
    };

    expect(await enforceStorageLimit("org-1", 100, deps)).toBeNull();
    expect((await enforceStorageLimit("org-1", 101, deps))?.status).toBe(402);
  });

  it("refuses even an unknown-size upload once the org is at its cap", async () => {
    const deps = { db: dbStoring(FREE_STORAGE), resolve: free, exempt: [] };

    expect((await enforceStorageLimit("org-1", 0, deps))?.status).toBe(402);
  });

  it("never treats a missing billing account as unlimited storage", async () => {
    // A resolver result standing for not_found (free tier, no explicit values)
    const notFound = async () =>
      ({ entitlements: [] }) as unknown as EntitlementsResponse;

    expect(
      (
        await enforceStorageLimit("org-1", FREE_STORAGE + 1, {
          db: dbStoring(0),
          resolve: notFound,
          exempt: [],
        })
      )?.status,
    ).toBe(402);
  });
});
