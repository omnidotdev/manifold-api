/**
 * IDP webhook handler for organization lifecycle events.
 *
 * Handles workspace deletions, member removals and role changes, which end or
 * narrow what the member's `mf_` tokens may do in that workspace, and account
 * deletions, which end every token the account minted.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia } from "elysia";

import {
  deactivateMemberTokens,
  deleteAccountData,
  deleteWorkspaceData,
} from "lib/auth/memberTokens";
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

interface UserDeletedPayload {
  eventType: "user.deleted";
  userId?: unknown;
  deletedAt?: unknown;
  timestamp?: unknown;
}

type IDPWebhookPayload =
  | OrganizationDeletedPayload
  | MemberPayload
  | UserDeletedPayload;

/** The slice of the authz provider a membership event touches */
type CachedAuthz = Pick<NonNullable<typeof defaultAuthz>, "invalidateCache">;

interface IdpWebhookDeps {
  /** Warden client whose cached answers about the member are dropped */
  authz?: CachedAuthz;
}

/** Ids Gatekeeper issues; anything else is refused before touching data */
const ID = /^[A-Za-z0-9_-]{1,128}$/;

const isId = (value: unknown): value is string =>
  typeof value === "string" && ID.test(value);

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

/**
 * An error, as safe to log: its name and, for a database error, its SQLSTATE.
 * Never the message, since a failed query's message carries its parameters
 */
const describeError = (err: unknown): string => {
  if (!(err instanceof Error)) return "unknown error";

  const code =
    (err.cause as { code?: unknown } | undefined)?.code ??
    (err as { code?: unknown }).code;

  return typeof code === "string" ? `${err.name} (${code})` : err.name;
};

/**
 * Handle organization deletion: freeze the workspace's namespaces, deactivate
 * their tokens and trusted publishers, and delete its audit entries (see
 * `deleteWorkspaceData`). Published versions stay readable. Idempotent
 */
const handleOrganizationDeleted = async (
  organizationId: string,
  authz: CachedAuthz | undefined,
): Promise<void> => {
  authz?.invalidateCache?.(`organization:${organizationId}:`);

  const deleted = await deleteWorkspaceData(organizationId);

  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "organization.deleted",
      organizationId,
      ...deleted,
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
 * Handle account deletion: deactivate every token and trusted publisher the
 * account made and detach it from them (see `deleteAccountData`), and drop
 * Warden's cached answers about it. Manifold keeps no user row or profile;
 * namespaces, repositories and published versions belong to their workspace
 * and stay with it. Idempotent: a redelivery changes nothing
 */
const handleUserDeleted = async (
  userId: string,
  authz: CachedAuthz | undefined,
): Promise<void> => {
  authz?.invalidateCache?.(`${userId}:`);

  const deleted = await deleteAccountData(userId);

  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "user.deleted",
      userId,
      ...deleted,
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
    async ({ body: rawBody, request, status }) => {
      // Fail closed: without a configured secret the caller cannot be
      // authenticated, so reject rather than process an unverified webhook
      if (!secret) {
        console.warn(
          "AUTH_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
        );
        return status(503, { error: "Webhook secret not configured" });
      }

      // The signature covers the raw bytes, so take the body as text: the
      // global rate limiter's hook makes Elysia parse a JSON body before this
      // runs, after which `request.text()` fails with "Body already used"
      const body = typeof rawBody === "string" ? rawBody : "";
      const signature = request.headers.get("x-idp-signature");

      if (!signature) return status(401, { error: "Missing signature" });

      if (!verifySignature(body, signature, secret))
        return status(401, { error: "Invalid signature" });

      let event: IDPWebhookPayload;
      try {
        event = JSON.parse(body);
      } catch {
        return status(400, { error: "Invalid body" });
      }

      if (typeof event !== "object" || event === null || Array.isArray(event))
        return status(400, { error: "Invalid body" });

      try {
        switch (event.eventType) {
          case "organization.deleted":
            if (!isId(event.organizationId))
              return status(400, { error: "Missing organizationId" });

            await handleOrganizationDeleted(event.organizationId, authz);
            break;
          case "user.deleted":
            // A deletion that names nothing is refused, so it is
            // dead-lettered rather than dropped
            if (!isId(event.userId))
              return status(400, { error: "Missing userId" });

            await handleUserDeleted(event.userId, authz);
            break;
          case "member.removed":
          case "member.role_changed": {
            const { organizationId, userId } = event;
            if (
              typeof organizationId !== "string" ||
              !organizationId ||
              typeof userId !== "string" ||
              !userId
            ) {
              return status(400, { error: "Missing organizationId or userId" });
            }

            if (event.eventType === "member.removed") {
              await handleMemberRemoved(
                organizationId,
                userId,
                event.timestamp,
                authz,
              );
            } else {
              handleMemberRoleChanged(organizationId, userId, authz);
            }
            break;
          }
          default:
            break;
        }

        return { received: true };
      } catch (err) {
        console.error(
          `[IDP Webhook] ${event.eventType} failed, Vortex will retry:`,
          describeError(err),
        );
        return status(500, { error: "Internal Server Error" });
      }
    },
    { parse: "text" },
  );

/**
 * IDP webhook receiver.
 * Receives organization lifecycle events from the IDP.
 */
const idpWebhook = createIdpWebhook(AUTH_WEBHOOK_SECRET);

export default idpWebhook;
