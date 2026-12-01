import { describe, expect, test } from "bun:test";

import federationRouter from "./router";

const call = (path: string, init?: RequestInit) =>
  federationRouter.handle(new Request(`http://localhost${path}`, init));

describe("federation admin routes", () => {
  test("refuse a request with no bearer token", async () => {
    const res = await call("/admin/federation/sources");
    expect(res.status).toBe(401);
  });

  test("refuse any bearer token, so a junk token cannot list sources", async () => {
    const res = await call("/admin/federation/sources", {
      headers: { Authorization: "Bearer x" },
    });
    expect(res.status).toBe(403);
  });

  test("refuse creating a source with any bearer token", async () => {
    const res = await call("/admin/federation/sources", {
      method: "POST",
      headers: { Authorization: "Bearer x", "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace: "evil",
        upstreamBaseUrl: "https://example.invalid",
        upstreamType: "oci",
      }),
    });
    expect(res.status).toBe(403);
  });
});
