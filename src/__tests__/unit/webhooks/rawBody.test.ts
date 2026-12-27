import { createHmac } from "node:crypto";

import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";

import { createIdpWebhook } from "lib/idp/webhooks";
import { globalRateLimit } from "lib/middleware/clientKey";
import { createBillingWebhook } from "lib/providers/webhooks";
import webhooks from "webhooks";

/**
 * The webhooks mounted the way the server mounts them: behind the global rate
 * limiter, whose hook reads the body, so Elysia parses it before the route
 * runs. Reading `request.text()` there failed with "Body already used" (a 500
 * for every delivery); the routes take the body as text instead
 */

const SECRET = "test-webhook-secret";

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

const dropped: string[] = [];

const app = new Elysia()
  .use(globalRateLimit())
  .use(
    new Elysia({ prefix: "/webhooks" })
      .use(createBillingWebhook(SECRET))
      .use(
        createIdpWebhook(SECRET, {
          authz: { invalidateCache: (pattern) => dropped.push(pattern) },
        }),
      ),
  );

const deliver = (
  path: string,
  header: string,
  payload: Record<string, unknown>,
) => {
  const body = JSON.stringify(payload);
  return app.handle(
    new Request(`http://localhost/webhooks/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", [header]: sign(body) },
      body,
    }),
  );
};

describe("webhooks behind the global rate limiter", () => {
  test("a signed JSON identity event is verified and handled", async () => {
    const res = await deliver("idp", "x-idp-signature", {
      eventType: "member.role_changed",
      organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      userId: "11111111-1111-4111-8111-111111111111",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(dropped).toContain(
      "11111111-1111-4111-8111-111111111111:organization:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:",
    );
  });

  test("a signed JSON billing event is verified and handled", async () => {
    const res = await deliver("billing", "x-billing-signature", {
      eventType: "entitlement.updated",
      entityType: "organization",
      entityId: "org_123",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });

  test("a signed entitlement event without its entity is refused", async () => {
    const res = await deliver("billing", "x-billing-signature", {
      eventType: "entitlement.updated",
    });

    expect(res.status).toBe(400);
  });
});

describe("the server's webhooks plugin", () => {
  test("refuses identity and billing deliveries while their secrets are unset", async () => {
    const mounted = new Elysia().use(globalRateLimit()).use(webhooks);

    for (const path of ["idp", "billing"]) {
      const res = await mounted.handle(
        new Request(`http://localhost/webhooks/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );

      expect(res.status).toBe(503);
    }
  });
});
