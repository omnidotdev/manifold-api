import { describe, expect, it } from "bun:test";

import { parseMaxRequestBodyBytes } from "lib/config/env.config";
import {
  StorageQuotaExceededError,
  exceedsBudgetUpfront,
  limitBodyStream,
  uploadBudget,
} from "./uploadQuota";

const allowance = (remaining: number) => ({
  limit: 1_000,
  current: 1_000 - remaining,
  remaining,
  tier: "free",
});

/** A stream emitting the given chunk sizes */
const bodyOf = (...sizes: number[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size));
      controller.close();
    },
  });

/** Drain a stream, returning the bytes read */
const drain = async (stream: ReadableStream<Uint8Array>) => {
  let total = 0;
  for await (const chunk of stream) total += chunk.byteLength;
  return total;
};

describe("uploadBudget", () => {
  it("subtracts bytes the session already holds from the remaining quota", () => {
    expect(uploadBudget(allowance(500), 200)).toBe(300);
  });

  it("is unbounded when no cap applies", () => {
    expect(uploadBudget(null, 10)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("exceedsBudgetUpfront", () => {
  it("refuses a declared length larger than the budget", () => {
    expect(exceedsBudgetUpfront(100, 101)).toBe(true);
    expect(exceedsBudgetUpfront(100, 100)).toBe(false);
  });

  it("refuses any upload once nothing fits", () => {
    expect(exceedsBudgetUpfront(0, undefined)).toBe(true);
    expect(exceedsBudgetUpfront(-5, 0)).toBe(true);
  });

  it("defers to the running count when no length is declared", () => {
    expect(exceedsBudgetUpfront(100, undefined)).toBe(false);
  });
});

describe("limitBodyStream", () => {
  it("passes a body within the budget through untouched", async () => {
    const quota = limitBodyStream(bodyOf(40, 60), 100);

    expect(await drain(quota.stream)).toBe(100);
    expect(quota.exceeded()).toBe(false);
  });

  it("errors as soon as the running count passes the budget", async () => {
    const quota = limitBodyStream(bodyOf(60, 60, 60), 100);

    await expect(drain(quota.stream)).rejects.toBeInstanceOf(
      StorageQuotaExceededError,
    );
    expect(quota.exceeded()).toBe(true);
  });

  it("returns the original stream when uncapped", () => {
    const body = bodyOf(1);

    expect(limitBodyStream(body, Number.POSITIVE_INFINITY).stream).toBe(body);
  });
});

describe("parseMaxRequestBodyBytes", () => {
  it("defaults to 10 GiB", () => {
    expect(parseMaxRequestBodyBytes(undefined)).toBe(10 * 1024 ** 3);
    expect(parseMaxRequestBodyBytes("not-a-number")).toBe(10 * 1024 ** 3);
    expect(parseMaxRequestBodyBytes("-1")).toBe(10 * 1024 ** 3);
  });

  it("accepts a positive byte count", () => {
    expect(parseMaxRequestBodyBytes("1073741824")).toBe(1024 ** 3);
  });
});
