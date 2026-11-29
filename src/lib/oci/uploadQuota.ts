/**
 * Storage-quota enforcement for streamed OCI blob uploads.
 *
 * A blob's size is unknown when its upload session starts, so the org's
 * storage cap is enforced on the bytes themselves as they arrive: a declared
 * `Content-Length` that cannot fit is refused before any byte is read, and a
 * running byte count aborts the upload as soon as it passes the org's remaining
 * quota (covering bodies with no or an understated `Content-Length`)
 */

import { eq } from "drizzle-orm";

import { getStorageAllowance } from "lib/billing";
import { dbPool } from "lib/db";
import { namespaceTable, repositoryTable } from "lib/db/schema";

import type { StorageAllowance } from "lib/billing";

/** Raised (as a stream error) when an upload passes the org's storage quota */
export class StorageQuotaExceededError extends Error {
  constructor() {
    super("Storage quota exceeded");
    this.name = "StorageQuotaExceededError";
  }
}

/**
 * Bytes this upload may still add: the org's remaining quota minus what the
 * session already holds. `Infinity` when no cap applies
 */
export const uploadBudget = (
  allowance: StorageAllowance | null,
  alreadyUploaded: number,
): number =>
  allowance ? allowance.remaining - alreadyUploaded : Number.POSITIVE_INFINITY;

/**
 * Whether an upload is refused before reading its body: nothing fits in the
 * budget, or the declared length already exceeds it
 */
export const exceedsBudgetUpfront = (
  budget: number,
  declaredLength: number | undefined,
): boolean =>
  budget <= 0 || (declaredLength !== undefined && declaredLength > budget);

/**
 * Pass `body` through, erroring with {@link StorageQuotaExceededError} as soon
 * as more than `maxBytes` have flowed, so the consumer (storage upload) stops
 * without the excess ever being written. `exceeded()` reports whether the cap
 * tripped, for callers whose consumer wraps the stream error
 */
export const limitBodyStream = (
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): { stream: ReadableStream<Uint8Array>; exceeded: () => boolean } => {
  let tripped = false;

  if (maxBytes === Number.POSITIVE_INFINITY) {
    return { stream: body, exceeded: () => tripped };
  }

  let seen = 0;

  const stream = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;

        if (seen > maxBytes) {
          tripped = true;
          controller.error(new StorageQuotaExceededError());
          return;
        }

        controller.enqueue(chunk);
      },
    }),
  );

  return { stream, exceeded: () => tripped };
};

/**
 * Storage allowance for the org that owns a repository (`null` when uncapped
 * or the repository has no org)
 */
export const repositoryStorageAllowance = async (
  repositoryId: string,
  {
    db = dbPool,
    allowance = getStorageAllowance,
  }: {
    db?: typeof dbPool;
    allowance?: typeof getStorageAllowance;
  } = {},
): Promise<StorageAllowance | null> => {
  const [row] = await db
    .select({ organizationId: namespaceTable.organizationId })
    .from(repositoryTable)
    .innerJoin(
      namespaceTable,
      eq(repositoryTable.namespaceId, namespaceTable.id),
    )
    .where(eq(repositoryTable.id, repositoryId))
    .limit(1);

  if (!row?.organizationId) return null;

  return allowance(row.organizationId);
};
