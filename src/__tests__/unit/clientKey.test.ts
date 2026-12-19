import { describe, expect, test } from "bun:test";

import { clientRateLimitKey } from "lib/middleware/clientKey";

const req = (headers: Record<string, string> = {}) =>
  new Request("https://api.manifold.omni.dev/v2/", { headers });

const serverWithIp = (address: string) => ({
  requestIP: () => ({ address }),
});

describe("clientRateLimitKey", () => {
  test("uses the entry the ingress appended, not client-written ones", () => {
    expect(
      clientRateLimitKey(
        req({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" }),
        serverWithIp("10.0.0.1"),
      ),
    ).toBe("ip:5.6.7.8");
  });

  test("ignores a rotated left-most X-Forwarded-For entry", () => {
    const keys = ["1.1.1.1", "2.2.2.2", "3.3.3.3"].map((spoofed) =>
      clientRateLimitKey(
        req({ "x-forwarded-for": `${spoofed}, 5.6.7.8` }),
        serverWithIp("10.0.0.1"),
      ),
    );

    expect(new Set(keys)).toEqual(new Set(["ip:5.6.7.8"]));
  });

  test("ignores client-sent CF-Connecting-IP and X-Real-IP", () => {
    expect(
      clientRateLimitKey(
        req({
          "cf-connecting-ip": "9.9.9.9",
          "x-real-ip": "8.8.8.8",
          "x-forwarded-for": "5.6.7.8",
        }),
        serverWithIp("10.0.0.1"),
      ),
    ).toBe("ip:5.6.7.8");
  });

  test("counts an IPv6 client as its /64", () => {
    expect(
      clientRateLimitKey(
        req({ "x-forwarded-for": "2001:db8:abcd:12::1" }),
        serverWithIp("10.0.0.1"),
      ),
    ).toBe("ip:2001:db8:abcd:12::/64");
  });

  test("falls back to the socket IP", () => {
    expect(clientRateLimitKey(req(), serverWithIp("10.0.0.9"))).toBe(
      "ip:10.0.0.9",
    );
  });

  test('returns "unknown" when nothing resolves', () => {
    expect(clientRateLimitKey(req(), null)).toBe("ip:unknown");
  });
});
