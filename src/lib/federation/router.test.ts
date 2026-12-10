import { describe, expect, mock, test } from "bun:test";

import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
} from "@omnidotdev/providers/auth";

import federationRouter, { createFederationRouter } from "./router";
import { authorizeFederationStaff } from "./staffAuth";

import type { FederationStaffAuth } from "./staffAuth";

const STAFF_TOKEN = "staff-token";
const MEMBER_TOKEN = "member-token";
const STAFF_ID = "gk-staff";
const MEMBER_ID = "gk-member";

/** Gatekeeper stand-in: two valid tokens, everything else refused */
const verifier: FederationStaffAuth["verifier"] = {
  verify: async (token) => {
    const sub = { [STAFF_TOKEN]: STAFF_ID, [MEMBER_TOKEN]: MEMBER_ID }[token];
    if (!sub) {
      throw new AuthenticationError(
        "Userinfo refused the token (401)",
        ACCESS_TOKEN_ERROR.userinfoRejected,
      );
    }
    return { claims: { sub }, jwt: null };
  },
};

/** Warden stand-in: only STAFF_ID is on the staff list */
const staffGate = {
  isStaff: mock(
    async ({ userId }: { userId: string | null | undefined }) =>
      userId === STAFF_ID,
  ),
};

const router = createFederationRouter({ verifier, staffGate });

const call = (
  app: { handle: (req: Request) => Promise<Response> },
  path: string,
  init?: RequestInit,
) => app.handle(new Request(`http://localhost${path}`, init));

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("federation admin routes", () => {
  test("refuse a request with no bearer token", async () => {
    const res = await call(router, "/admin/federation/sources");
    expect(res.status).toBe(401);
  });

  test("refuse a token that does not verify", async () => {
    const res = await call(router, "/admin/federation/sources", {
      headers: bearer("x"),
    });
    expect(res.status).toBe(401);
  });

  test("refuse a verified caller who is not Omni staff", async () => {
    const res = await call(router, "/admin/federation/sources", {
      headers: bearer(MEMBER_TOKEN),
    });
    expect(res.status).toBe(403);
    expect(staffGate.isStaff).toHaveBeenLastCalledWith({
      userId: MEMBER_ID,
      level: "staff",
    });
  });

  test("refuse a non-staff create before validating the body", async () => {
    const res = await call(router, "/admin/federation/sources", {
      method: "POST",
      headers: { ...bearer(MEMBER_TOKEN), "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: "evil" }),
    });
    expect(res.status).toBe(403);
  });

  test("let Omni staff list, create and delete sources", async () => {
    const list = await call(router, "/admin/federation/sources", {
      headers: bearer(STAFF_TOKEN),
    });
    expect(list.status).toBe(200);
    expect(Array.isArray((await list.json()).sources)).toBe(true);

    const created = await call(router, "/admin/federation/sources", {
      method: "POST",
      headers: { ...bearer(STAFF_TOKEN), "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace: `staff-test-${crypto.randomUUID()}`,
        upstreamBaseUrl: "https://example.invalid",
        upstreamType: "oci",
        enabled: false,
      }),
    });
    expect(created.status).toBe(201);
    const { source } = await created.json();

    const deleted = await call(
      router,
      `/admin/federation/sources/${source.id}`,
      { method: "DELETE", headers: bearer(STAFF_TOKEN) },
    );
    expect(deleted.status).toBe(200);
  });

  test("refuse every request when the staff list is not configured", async () => {
    // The live router in tests has no AUTHZ_API_URL or AUTHZ_SERVICE_KEY
    const noToken = await call(federationRouter, "/admin/federation/sources");
    expect(noToken.status).toBe(401);

    const unconfigured = createFederationRouter({ verifier, staffGate: null });
    const res = await call(unconfigured, "/admin/federation/sources", {
      headers: bearer(STAFF_TOKEN),
    });
    expect(res.status).toBe(403);

    const live = await call(federationRouter, "/admin/federation/sources", {
      headers: bearer(STAFF_TOKEN),
    });
    expect(live.status).toBe(403);
  });
});

describe("authorizeFederationStaff", () => {
  test("admits staff with their verified id", async () => {
    expect(
      await authorizeFederationStaff(`Bearer ${STAFF_TOKEN}`, {
        verifier,
        staffGate,
      }),
    ).toEqual({ ok: true, userId: STAFF_ID });
  });

  test("never checks a registry API token against Gatekeeper", async () => {
    const verify = mock(verifier.verify);
    const result = await authorizeFederationStaff(
      `Bearer mf_${"a".repeat(43)}`,
      {
        verifier: { verify },
        staffGate,
      },
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(verify).not.toHaveBeenCalled();
  });

  test("answers 503 when Gatekeeper cannot answer", async () => {
    const result = await authorizeFederationStaff(`Bearer ${STAFF_TOKEN}`, {
      verifier: {
        verify: async () => {
          throw new AuthenticationError(
            "Userinfo is unreachable",
            ACCESS_TOKEN_ERROR.userinfoUnavailable,
          );
        },
      },
      staffGate,
    });
    expect(result).toMatchObject({ ok: false, status: 503 });
  });

  test("refuses when the staff list cannot answer", async () => {
    // An enforce-mode staff gate resolves false on any Warden failure
    const result = await authorizeFederationStaff(`Bearer ${STAFF_TOKEN}`, {
      verifier,
      staffGate: { isStaff: async () => false },
    });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });
});
