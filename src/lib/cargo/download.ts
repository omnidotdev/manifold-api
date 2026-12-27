import { and, eq } from "drizzle-orm";

import { enforceUsageLimit, recordUsage } from "lib/billing";
import { authenticateCargoToken } from "lib/cargo/auth";
import { cargoError } from "lib/cargo/errors";
import { isValidCrateName } from "lib/cargo/prefix";
import { dbPool } from "lib/db";
import { recordDownload } from "lib/db/recordDownload";
import {
  artifactTable,
  namespaceTable,
  repositoryTable,
  tagTable,
} from "lib/db/schema";
import { storage } from "lib/storage";

/**
 * Handle `GET /api/v1/crates/:crate/:version/download`.
 */
export const downloadHandler = async (
  namespace: string,
  crateName: string,
  version: string,
  set: { status?: number; headers: Record<string, string> },
  request?: Request,
) => {
  // Validate crate name
  if (!isValidCrateName(crateName)) {
    set.status = 400;
    return cargoError(`invalid crate name: ${crateName}`);
  }

  // Find namespace
  const [ns] = await dbPool
    .select()
    .from(namespaceTable)
    .where(eq(namespaceTable.name, namespace))
    .limit(1);

  if (!ns) {
    set.status = 404;
    return cargoError("namespace not found");
  }

  // Find repo
  const [repo] = await dbPool
    .select()
    .from(repositoryTable)
    .where(
      and(
        eq(repositoryTable.namespaceId, ns.id),
        eq(repositoryTable.name, crateName),
      ),
    )
    .limit(1);

  if (!repo) {
    set.status = 404;
    return cargoError(`crate not found: ${crateName}`);
  }

  // Auth check for private namespaces
  if (!repo.isPublic) {
    const auth = await authenticateCargoToken(
      request?.headers.get("Authorization") ?? null,
    );
    if (!auth || auth.namespaceId !== ns.id) {
      set.status = 403;
      return cargoError("authentication required for private crates");
    }
  }

  // Find artifact via tag
  const [tagRow] = await dbPool
    .select({ artifact: artifactTable })
    .from(tagTable)
    // a tag only ever resolves to an artifact of its own repository
    .innerJoin(
      artifactTable,
      and(
        eq(tagTable.artifactId, artifactTable.id),
        eq(artifactTable.repositoryId, tagTable.repositoryId),
      ),
    )
    .where(and(eq(tagTable.repositoryId, repo.id), eq(tagTable.name, version)))
    .limit(1);

  if (!tagRow) {
    set.status = 404;
    return cargoError(`version not found: ${crateName}@${version}`);
  }

  const { artifact } = tagRow;

  // Cap + record bandwidth for billing
  if (ns.organizationId) {
    const overLimit = await enforceUsageLimit(
      ns.organizationId,
      "bandwidth_bytes",
      "Bandwidth",
      artifact.size,
    );
    if (overLimit) {
      set.status = overLimit.status;
      return overLimit.body;
    }
    await recordUsage(
      "organization",
      ns.organizationId,
      "bandwidth_bytes",
      artifact.size,
    );
  }

  recordDownload(repo.id);

  // Stream from blob storage
  if (artifact.storagePath) {
    const blob = await storage.get(artifact.digest);

    if (blob) {
      const body = blob.buffer.slice(
        blob.byteOffset,
        blob.byteOffset + blob.byteLength,
      ) as ArrayBuffer;

      return new Response(body, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(artifact.size),
          "Content-Disposition": `attachment; filename="${crateName}-${version}.crate"`,
        },
      });
    }
  }

  set.status = 404;
  return cargoError("crate blob not found in storage");
};
