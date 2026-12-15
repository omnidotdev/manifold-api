/**
 * IDP webhook handler for organization lifecycle events.
 *
 * Handles workspace deletions, and member removals and role changes, which end
 * or narrow what the member's `mf_` tokens may do in that workspace.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import { deactivateMemberTokens } from "lib/auth/memberTokens";
import { AUTH_WEBHOOK_SECRET } from "lib/config/env.config";
import { authz as defaultAuthz } from "lib/providers";

interface OrganizationDeletedPayload {
  eventType: "organization.deleted";
  organizationId: string;
  deletedAt: string;
}

interface MemberPayload {
  eventType: "member.removed" | "member.role_changed";
  organizationId?: unknown;
  userId?: unknown;
  /** When the event happened (the CloudEvent time Vortex delivers) */
  timestamp?: unknown;
}

type IDPWebhookPayload = OrganizationDeletedPayload | MemberPayload;

/** The slice of the authz provider a membership event touches */
type CachedAuthz = Pick<NonNullable<typeof defaultAuthz>, "invalidateCache">;

interface IdpWebhookDeps {
  /** Warden client whose cached answers about the member are dropped */
  authz?: CachedAuthz;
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
  payload: OrganizationDeletedPayload,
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

/** When an event says it happened, as ISO 8601, or null when it carries no readable time */
const eventTime = (timestamp: unknown): string | null => {
  const parsed =
    typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
};

/**
 * Drop Warden's cached answers about one member of one workspace, so the next
 * use of their tokens asks again (`creatorScopeCeiling`)
 */
const forgetMemberRoles = (
  authz: CachedAuthz | undefined,
  organizationId: string,
  userId: string,
): void => {
  authz?.invalidateCache?.(`${userId}:organization:${organizationId}:`);
};

/**
 * Handle member removal: deactivate the tokens the member minted for the
 * workspace's namespaces before the removal. Ordered by the event's own time,
 * so a removal replayed or delivered after the member rejoined leaves the
 * tokens they minted since alone. Idempotent: a redelivery deactivates nothing
 */
const handleMemberRemoved = async (
  organizationId: string,
  userId: string,
  timestamp: unknown,
  authz: CachedAuthz | undefined,
): Promise<void> => {
  forgetMemberRoles(authz, organizationId, userId);

  // Without a readable time, order the removal at receipt: that can only
  // deactivate more, and the member can mint a new token if they are back
  const stated = eventTime(timestamp);
  if (!stated) {
    console.warn(
      "[IDP Webhook] member.removed without a readable time, ordered at receipt",
    );
  }
  const removedAt = stated ?? new Date().toISOString();

  const tokensDeactivated = await deactivateMemberTokens({
    organizationId,
    userId,
    removedAt,
  });

  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "member.removed",
      organizationId,
      userId,
      tokensDeactivated,
      removedAt,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Handle a member's role change. The event carries no roles, and a token's
 * scope is held to its creator's current role on every use, so dropping the
 * cached answers makes the next use re-check the member with Warden: a demoted
 * admin's `admin` tokens act as `write` from then on
 */
const handleMemberRoleChanged = (
  organizationId: string,
  userId: string,
  authz: CachedAuthz | undefined,
): void => {
  forgetMemberRoles(authz, organizationId, userId);

  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "member.role_changed",
      organizationId,
      userId,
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
 * 2. Processes organization and membership lifecycle events
 */
export const createIdpWebhook = (
  secret: string | undefined,
  { authz = defaultAuthz }: IdpWebhookDeps = {},
) =>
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
          case "member.removed":
          case "member.role_changed": {
            const { organizationId, userId } = body;
            if (
              typeof organizationId !== "string" ||
              !organizationId ||
              typeof userId !== "string" ||
              !userId
            ) {
              set.status = 400;
              return { error: "Missing organizationId or userId" };
            }

            if (body.eventType === "member.removed") {
              await handleMemberRemoved(
                organizationId,
                userId,
                body.timestamp,
                authz,
              );
            } else {
              handleMemberRoleChanged(organizationId, userId, authz);
            }
            break;
          }
          default:
            console.warn(`Unknown IDP event type: ${eventType}`);
        }

        set.status = 200;
        return { received: true };
      } catch (err) {
        console.error("Error processing IDP webhook:", err);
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
