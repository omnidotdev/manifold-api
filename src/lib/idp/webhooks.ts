import { logSafeError } from "lib/logging/logSafeError";
/**
 * IDP webhook handler for organization lifecycle events.
 *
 * Handles events from the IDP when organizations are deleted.
 * Extend this handler to clean up org-scoped resources as needed.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import { AUTH_WEBHOOK_SECRET } from "lib/config/env.config";

interface IDPWebhookPayload {
  eventType: "organization.deleted";
  organizationId: string;
  deletedAt: string;
}

/**
 * Verify HMAC-SHA256 signature from the IDP.
 */
const verifySignature = (
  payload: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expectedSignature = createHmac("sha256", secret)
      .update(payload)
      .digest("hex");

    const signatureBuffer = Buffer.from(signature, "hex");
    const expectedBuffer = Buffer.from(expectedSignature, "hex");

    if (signatureBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(signatureBuffer, expectedBuffer);
  } catch {
    return false;
  }
};

/**
 * Handle organization deletion.
 * Extend this function to clean up org-scoped resources.
 */
const handleOrganizationDeleted = async (
  payload: IDPWebhookPayload,
): Promise<void> => {
  const { organizationId, deletedAt } = payload;

  // No org-scoped resources to clean up yet. Once namespaces/repos
  // are org-scoped, add cascade deletion or soft-delete here

  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "organization.deleted",
      organizationId,
      deletedAt,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Build the IDP webhook receiver, parameterized by the signing secret so it
 * can be exercised with an injected secret in tests (the real
 * AUTH_WEBHOOK_SECRET is snapshotted at process boot, see the default export
 * below).
 *
 * This handler:
 * 1. Verifies HMAC-SHA256 signature
 * 2. Processes organization lifecycle events
 */
export const createIdpWebhook = (secret: string | undefined) =>
  new Elysia().post(
    "/idp",
    async ({ request, headers, set }) => {
      const signature = headers["x-idp-signature"];
      const eventType = headers["x-idp-event"];

      try {
        const rawBody = await request.text();

        // Fail closed: without a configured secret the caller cannot be
        // authenticated, so reject rather than process an unverified webhook
        if (!secret) {
          console.warn(
            "AUTH_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
          );
          set.status = 503;
          return { error: "Webhook secret not configured" };
        }

        if (!signature) {
          set.status = 401;
          return { error: "Missing signature" };
        }

        if (!verifySignature(rawBody, signature, secret)) {
          set.status = 401;
          return { error: "Invalid signature" };
        }

        const body = JSON.parse(rawBody) as IDPWebhookPayload;

        switch (body.eventType) {
          case "organization.deleted":
            await handleOrganizationDeleted(body);
            break;
          default:
            console.warn(`Unknown IDP event type: ${eventType}`);
        }

        set.status = 200;
        return { received: true };
      } catch (err) {
        console.error("Error processing IDP webhook:", logSafeError(err));
        set.status = 500;
        return { error: "Internal Server Error" };
      }
    },
    {
      headers: t.Object({
        "x-idp-signature": t.Optional(t.String()),
        "x-idp-event": t.Optional(t.String()),
      }),
    },
  );

/**
 * IDP webhook receiver.
 * Receives organization lifecycle events from the IDP.
 */
const idpWebhook = createIdpWebhook(AUTH_WEBHOOK_SECRET);

export default idpWebhook;
