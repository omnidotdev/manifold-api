import { afterEach, describe, expect, test } from "bun:test";

import { ACCESS_TOKEN_ERROR } from "@omnidotdev/providers/auth";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { liveFederationStaffAuth } from "lib/federation/staffAuth";
import { HttpResponse, http } from "msw";
import {
  generateTestToken,
  mswServer,
  TEST_USER_ID,
} from "test/setup/mswServer";

afterEach(() => {
  mswServer.resetHandlers();
});

describe("federation staff token check", () => {
  test("keeps accepting an opaque access token through userinfo", async () => {
    const { claims, jwt } =
      await liveFederationStaffAuth.verifier.verify("opaque-staff-token");

    expect(claims.sub).toBe(TEST_USER_ID);
    expect(jwt).toBeNull();
  });

  test("accepts an opaque token from any client while AUTH_CLIENT_IDS is unset", async () => {
    expect(process.env.AUTH_CLIENT_IDS).toBeUndefined();
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ sub: TEST_USER_ID, azp: "another-product-client" }),
      ),
    );

    const { claims, jwt } = await liveFederationStaffAuth.verifier.verify(
      "opaque-staff-token-other-client",
    );

    expect(claims.sub).toBe(TEST_USER_ID);
    expect(jwt).toBeNull();
  });

  test("refuses a JWT for another API even while AUTH_AUDIENCE_MODE is unset", async () => {
    expect(process.env.AUTH_AUDIENCE_MODE).toBeUndefined();
    const token = await generateTestToken({
      aud: ["https://api.keystone.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
    });

    const err = await liveFederationStaffAuth.verifier.verify(token).then(
      () => null,
      (e: unknown) => e,
    );

    expect((err as { code?: string }).code).toBe(
      ACCESS_TOKEN_ERROR.invalidAudience,
    );
  });

  test("reports a userinfo outage as unavailable", async () => {
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    );

    const err = await liveFederationStaffAuth.verifier
      .verify("opaque-staff-token-outage")
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect((err as { code?: string }).code).toBe(
      ACCESS_TOKEN_ERROR.userinfoUnavailable,
    );
  });
});
