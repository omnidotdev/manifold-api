import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia } from "elysia";

import { BILLING_WEBHOOK_SECRET } from "lib/config/env.config";
import { billing } from "lib/providers";

interface BillingWebhookPayload {
  eventType: string;
  entityType: string;
  entityId: string;
  productId: string;
  featureKey?: string;
  value?: unknown;
  version: number;
  timestamp: string;
  billingAccountId?: string;
}

/** Whether `signature` is the hex HMAC-SHA256 of `body` under `secret` */
const verifySignature = (
  body: string,
  signature: string,
  secret: string,
): boolean => {
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
};

/** Entitlement events this route acts on */
const ENTITLEMENT_EVENTS = new Set([
  "entitlement.created",
  "entitlement.updated",
  "entitlement.deleted",
]);

/**
 * Build the billing webhook receiver, parameterized by the signing secret so
 * it can be exercised with an injected secret in tests (the real
 * BILLING_WEBHOOK_SECRET is snapshotted at process boot, see the default
 * export below).
 *
 * This handler:
 * 1. Verifies the HMAC-SHA256 signature of the raw body (an unset secret is a
 *    503, an unsigned or wrongly signed delivery a 401)
 * 2. Invalidates the local billing cache for the entitlement's entity (one
 *    without its entity is a 400)
 */
export const createBillingWebhook = (secret: string | undefined) =>
  new Elysia().post(
    "/billing",
    ({ body: rawBody, request, status }) => {
      // Fail closed: without a configured secret the caller cannot be
      // authenticated, so reject rather than process an unverified webhook
      if (!secret) {
        console.warn(
          "BILLING_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
        );
        return status(503, { error: "Webhook secret not configured" });
      }

      // The signature covers the raw bytes, so take the body as text: the
      // global rate limiter's hook makes Elysia parse a JSON body before this
      // runs, after which `request.text()` fails with "Body already used"
      const body = typeof rawBody === "string" ? rawBody : "";
      const signature = request.headers.get("x-billing-signature");

      if (!signature) return status(401, { error: "Missing signature" });

      if (!verifySignature(body, signature, secret))
        return status(401, { error: "Invalid signature" });

      let event: Partial<BillingWebhookPayload>;
      try {
        event = JSON.parse(body);
      } catch {
        return status(400, { error: "Invalid body" });
      }

      if (typeof event !== "object" || event === null || Array.isArray(event))
        return status(400, { error: "Invalid body" });

      if (!ENTITLEMENT_EVENTS.has(String(event.eventType)))
        return { received: true };

      const { entityType, entityId } = event;
      if (typeof entityType !== "string" || typeof entityId !== "string")
        return status(400, { error: "Missing entityType or entityId" });

      billing?.invalidateCache?.(entityType, entityId);

      return { received: true };
    },
    { parse: "text" },
  );

/**
 * Billing webhook receiver.
 * Receives entitlement change events from the billing service.
 */
const billingWebhook = createBillingWebhook(BILLING_WEBHOOK_SECRET);

export default billingWebhook;
