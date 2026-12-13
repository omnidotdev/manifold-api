import { describe, expect, test } from "bun:test";

import { HttpResponse, http } from "msw";
import { mswServer } from "test/setup/mswServer";

import { createManifoldAuthz } from "lib/providers";

const WARDEN_URL = "https://warden.manifold-authz.test";

describe("Warden authz client", () => {
  test("authenticates permission checks with the service key", async () => {
    const seenKeys: Array<string | null> = [];
    mswServer.use(
      http.post(`${WARDEN_URL}/check`, ({ request }) => {
        seenKeys.push(request.headers.get("x-service-key"));
        return HttpResponse.json({ allowed: true });
      }),
    );

    const authz = createManifoldAuthz({
      apiUrl: WARDEN_URL,
      serviceKey: "test-warden-service-key",
    });

    const allowed = await authz?.checkPermission(
      "user-1",
      "organization",
      "org-1",
      "admin",
    );

    expect(allowed).toBe(true);
    expect(seenKeys).toEqual(["test-warden-service-key"]);
  });

  test("is not built without a PDP URL", () => {
    expect(
      createManifoldAuthz({ serviceKey: "test-warden-service-key" }),
    ).toBeUndefined();
  });
});
