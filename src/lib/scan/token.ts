/**
 * @file Short-lived read tokens the scan worker pulls each image with.
 *
 * Trivy pulls the image it scans from this registry. With registry auth on, a
 * private image needs a token of its own namespace: one static token can only
 * ever read one namespace, so scans of every other namespace failed. The
 * worker mints a read token for the scanned image's namespace instead, used
 * for that one pull and revoked right after.
 */

import { eq } from "drizzle-orm";

import { generateApiToken } from "lib/auth/token";
import { dbPool } from "lib/db";
import { apiTokenTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";

/**
 * `createdBy` of every scan token: a platform token
 * (`lib/auth/platformTokens`), pruned after expiry with the broker's
 */
const SCAN_TOKEN_CREATOR = "system:scanner";

/** Lifetime of a scan token: long enough for one Trivy pull */
const SCAN_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Registry credentials Trivy reads from `TRIVY_USERNAME`/`TRIVY_PASSWORD` */
export interface ScanCredentials {
  username: string;
  password: string;
}

/**
 * Run `scan` with a read token for `namespaceId`, revoked when it returns or
 * throws. Without registry auth there is nothing to authenticate, so `scan`
 * runs with no credentials and no token is minted
 */
export const withScanToken = async <T>(
  namespaceId: string,
  scan: (credentials: ScanCredentials | undefined) => Promise<T>,
  { requireAuth, db = dbPool }: { requireAuth: boolean; db?: typeof dbPool },
): Promise<T> => {
  if (!requireAuth) return scan(undefined);

  const generated = generateApiToken();
  const [token] = await db
    .insert(apiTokenTable)
    .values({
      name: "scan",
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      namespaceId,
      scope: "read",
      createdBy: SCAN_TOKEN_CREATOR,
      description: "Pulls one image for a vulnerability scan",
      expiresAt: new Date(Date.now() + SCAN_TOKEN_TTL_MS).toISOString(),
    })
    .returning({ id: apiTokenTable.id });

  try {
    // Manifold reads the token from the password and ignores the username
    return await scan({ username: "scanner", password: generated.plaintext });
  } finally {
    await db
      .update(apiTokenTable)
      .set({ isActive: false, updatedAt: new Date().toISOString() })
      .where(eq(apiTokenTable.id, token.id))
      .catch((err) =>
        console.error(
          "[scan] Failed to revoke scan token:",
          describeError(err),
        ),
      );
  }
};
