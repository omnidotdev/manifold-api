import { describe, expect, test } from "bun:test";

import {
  DEFAULT_MAX_READ_TTL_SECONDS,
  DEFAULT_MAX_WRITE_TTL_SECONDS,
  DEFAULT_READ_TTL_SECONDS,
  DEFAULT_WRITE_TTL_SECONDS,
  MIN_TTL_SECONDS,
  parseRegistryTokenBrokers,
} from "lib/broker/config";
import { isRefusal, planBrokeredToken } from "lib/broker/decide";

import type { RegistryTokenBroker } from "lib/broker/config";

const ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";

const entry = (over: Record<string, unknown> = {}) => ({
  issuer: "https://issuer.example",
  audience: "manifold",
  subject: "system:serviceaccount:fractal-system:fractal-operator",
  namespacePrefix: "fractal-",
  organizationId: ORG,
  ...over,
});

const broker: RegistryTokenBroker = parseRegistryTokenBrokers(
  JSON.stringify([entry()]),
)[0];

describe("parseRegistryTokenBrokers", () => {
  test("parses an entry and fills the defaults", () => {
    expect(broker).toEqual({
      issuer: "https://issuer.example",
      audience: "manifold",
      subject: "system:serviceaccount:fractal-system:fractal-operator",
      jwksUri: null,
      jwksAuthTokenPath: null,
      namespacePrefix: "fractal-",
      organizationId: ORG,
      maxReadTtlSeconds: DEFAULT_MAX_READ_TTL_SECONDS,
      maxWriteTtlSeconds: DEFAULT_MAX_WRITE_TTL_SECONDS,
      allowPublicHost: false,
    });
  });

  test("drops malformed entries and keeps the valid ones", () => {
    const parsed = parseRegistryTokenBrokers(
      JSON.stringify([
        entry({ namespacePrefix: "fractal" }),
        entry({ namespacePrefix: "" }),
        entry({ namespacePrefix: "Fractal-" }),
        entry({ organizationId: "not-a-uuid" }),
        entry({ subject: "" }),
        entry({ maxWriteTtlSeconds: 10 }),
        entry({ allowPublicHost: "yes" }),
        entry({ jwksUri: "" }),
        "nope",
        entry({ subject: "system:serviceaccount:other:sa" }),
      ]),
    );
    expect(parsed.map((b) => b.subject)).toEqual([
      "system:serviceaccount:other:sa",
    ]);
  });

  test("a document that is not a JSON array disables the broker", () => {
    expect(parseRegistryTokenBrokers("{")).toEqual([]);
    expect(parseRegistryTokenBrokers("{}")).toEqual([]);
  });
});

describe("planBrokeredToken", () => {
  test("a read token covers its namespace with the default lifetime", () => {
    expect(
      planBrokeredToken(broker, { namespace: "fractal-core", scope: "read" }),
    ).toEqual({
      namespace: "fractal-core",
      scope: "read",
      repository: null,
      ttlSeconds: DEFAULT_READ_TTL_SECONDS,
      name: "broker:read:fractal-core",
    });
  });

  test("a write token names exactly one repository", () => {
    expect(
      planBrokeredToken(broker, {
        namespace: "fractal-matterforge",
        scope: "write",
        repository: "website",
      }),
    ).toEqual({
      namespace: "fractal-matterforge",
      scope: "write",
      repository: "website",
      ttlSeconds: DEFAULT_WRITE_TTL_SECONDS,
      name: "broker:write:fractal-matterforge/website",
    });
  });

  test("never reaches a namespace outside the prefix", () => {
    for (const namespace of ["omni", "fractal", "fractal-", "brian", "x-fractal-core"]) {
      const plan = planBrokeredToken(broker, { namespace, scope: "read" });
      expect(isRefusal(plan)).toBe(true);
    }
  });

  test("refuses names that are not lowercase DNS labels", () => {
    for (const namespace of [
      "fractal-Core",
      "fractal-core/website",
      "fractal-core-",
      "fractal-co re",
      `fractal-${"a".repeat(60)}`,
    ]) {
      const plan = planBrokeredToken(broker, { namespace, scope: "read" });
      expect(plan).toEqual({ status: 400, error: "Invalid namespace name" });
    }
  });

  test("never mints admin, and a write token must name a valid repository", () => {
    const ns = "fractal-core";
    expect(isRefusal(planBrokeredToken(broker, { namespace: ns, scope: "admin" }))).toBe(true);
    expect(isRefusal(planBrokeredToken(broker, { namespace: ns, scope: "write" }))).toBe(true);
    for (const repository of ["", "Website", "../omni/website", "web site", "-web", "web/", "a//b"]) {
      expect(
        isRefusal(planBrokeredToken(broker, { namespace: ns, scope: "write", repository })),
      ).toBe(true);
    }
    expect(
      isRefusal(
        planBrokeredToken(broker, {
          namespace: ns,
          scope: "read",
          repository: "website",
        }),
      ),
    ).toBe(true);
  });

  test("clamps the lifetime into the broker's bounds", () => {
    const tooLong = planBrokeredToken(broker, {
      namespace: "fractal-core",
      scope: "write",
      repository: "website",
      ttlSeconds: 10 * 24 * 60 * 60,
    });
    expect(isRefusal(tooLong) ? null : tooLong.ttlSeconds).toBe(
      DEFAULT_MAX_WRITE_TTL_SECONDS,
    );

    const tooShort = planBrokeredToken(broker, {
      namespace: "fractal-core",
      scope: "read",
      ttlSeconds: 1,
    });
    expect(isRefusal(tooShort) ? null : tooShort.ttlSeconds).toBe(
      MIN_TTL_SECONDS,
    );

    expect(
      isRefusal(
        planBrokeredToken(broker, {
          namespace: "fractal-core",
          scope: "read",
          ttlSeconds: 1.5,
        }),
      ),
    ).toBe(true);
  });
});
