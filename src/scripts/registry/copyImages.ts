import { readFileSync } from "node:fs";

import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import {
  artifactTable,
  namespaceTable,
  repositoryTable,
  tagTable,
} from "lib/db/schema";
import { parseRepoName } from "lib/oci/mount";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

/**
 * Copy images between repositories of this registry without moving a byte,
 * for moving a service's images to a new path (Fractal's per-project layout:
 * `omni/<service>` to `fractal-<project>/<service>`).
 *
 * Blobs are stored once by digest, so a copy is rows: each image's manifest
 * (an index's platform manifests too) and every config and layer it
 * references get an artifact row in the target repository pointing at the
 * same stored blob, and the image gets its tag there. Every copied image is
 * tagged in the target, since blob GC collects what no tag reaches. Nothing in
 * the source is changed, nothing anywhere is deleted, an existing row or tag
 * in the target is never overwritten, and an image missing any referenced
 * blob in the source is skipped, not copied half.
 *
 * Usage (dry run unless `--apply`):
 *   DATABASE_URL=postgres://... bun src/scripts/registry/copyImages.ts <plan.json> [--apply]
 *
 * The plan is a JSON array of
 *   { "from": "omni/website", "to": "fractal-matterforge/website",
 *     "images": [{ "digest": "sha256:...", "tag": "<commit sha>" }] }
 * The target namespace must exist (the registry token broker provisions it);
 * a missing target repository is created private.
 */

/** One source-to-target move */
interface CopyPlanEntry {
  from: string;
  to: string;
  images: { digest: string; tag: string }[];
}

/** What a copy did, or would do in a dry run, per image */
type ImageOutcome =
  | {
      from: string;
      to: string;
      digest: string;
      tag: string;
      rows: number;
      tagged: boolean;
    }
  | { from: string; to: string; digest: string; tag: string; skipped: string };

type Db = NodePgDatabase<Record<string, unknown>>;

type Artifact = typeof artifactTable.$inferSelect;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** A tag the distribution spec accepts */
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** The digests a manifest or index references (config, layers, manifests) */
export const referencedDigests = (content: string | null): string[] => {
  if (!content) return [];
  try {
    const manifest = JSON.parse(content) as {
      config?: { digest?: unknown };
      layers?: { digest?: unknown }[];
      manifests?: { digest?: unknown }[];
    };
    return [
      manifest.config?.digest,
      ...(manifest.layers ?? []).map((l) => l.digest),
      ...(manifest.manifests ?? []).map((m) => m.digest),
    ].filter((d): d is string => typeof d === "string");
  } catch {
    return [];
  }
};

/** Parse and check a plan document */
export const parsePlan = (raw: unknown): CopyPlanEntry[] => {
  if (!Array.isArray(raw)) throw new Error("the plan must be a JSON array");
  return raw.map((entry, index) => {
    const e = entry as Partial<CopyPlanEntry>;
    const valid =
      typeof e.from === "string" &&
      e.from.includes("/") &&
      typeof e.to === "string" &&
      e.to.includes("/") &&
      e.from !== e.to &&
      Array.isArray(e.images) &&
      e.images.every(
        (image) =>
          typeof image?.digest === "string" &&
          DIGEST.test(image.digest) &&
          typeof image.tag === "string" &&
          TAG.test(image.tag),
      );
    if (!valid) throw new Error(`plan entry ${index} is invalid`);
    return e as CopyPlanEntry;
  });
};

const findRepository = async (db: Db, name: string) => {
  const { namespace, repo } = parseRepoName(name);
  const [row] = await db
    .select({ repository: repositoryTable, namespace: namespaceTable })
    .from(repositoryTable)
    .innerJoin(
      namespaceTable,
      eq(repositoryTable.namespaceId, namespaceTable.id),
    )
    .where(
      and(eq(namespaceTable.name, namespace), eq(repositoryTable.name, repo)),
    )
    .limit(1);
  return row;
};

/**
 * Every artifact an image needs, read from `repositoryId`: the manifest, the
 * platform manifests of an index, and their configs and layers. `missing`
 * names any referenced digest the repository does not hold
 */
const collectImage = async (
  db: Db,
  repositoryId: string,
  digest: string,
): Promise<{ artifacts: Artifact[]; missing: string[] }> => {
  const found = new Map<string, Artifact>();
  const missing: string[] = [];
  let pending = [digest];
  while (pending.length > 0) {
    const rows = await db
      .select()
      .from(artifactTable)
      .where(
        and(
          eq(artifactTable.repositoryId, repositoryId),
          inArray(artifactTable.digest, pending),
        ),
      );
    const byDigest = new Map(rows.map((row) => [row.digest, row]));
    const next: string[] = [];
    for (const want of pending) {
      const row = byDigest.get(want);
      if (!row) {
        missing.push(want);
        continue;
      }
      found.set(want, row);
      for (const ref of referencedDigests(row.content)) {
        if (!found.has(ref) && !next.includes(ref)) next.push(ref);
      }
    }
    pending = next.filter((d) => !found.has(d));
  }
  return { artifacts: [...found.values()], missing };
};

/**
 * Copy the planned images. With `apply` false nothing is written and the
 * outcomes say what would be
 */
export const copyImages = async (
  db: Db,
  plan: CopyPlanEntry[],
  { apply }: { apply: boolean },
): Promise<ImageOutcome[]> => {
  const outcomes: ImageOutcome[] = [];
  for (const entry of plan) {
    const source = await findRepository(db, entry.from);
    const skipAll = (skipped: string) =>
      entry.images.map((image) => ({
        ...image,
        from: entry.from,
        to: entry.to,
        skipped,
      }));
    if (!source) {
      outcomes.push(...skipAll("source repository not found"));
      continue;
    }
    const { namespace: targetNamespace, repo: targetRepo } = parseRepoName(
      entry.to,
    );
    const [namespace] = await db
      .select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, targetNamespace))
      .limit(1);
    if (!namespace) {
      outcomes.push(...skipAll("target namespace not found"));
      continue;
    }

    let target = await findRepository(db, entry.to);
    if (!target && apply) {
      await db
        .insert(repositoryTable)
        .values({
          namespaceId: namespace.id,
          name: targetRepo,
          artifactType: source.repository.artifactType,
          isPublic: false,
        })
        .onConflictDoNothing();
      target = await findRepository(db, entry.to);
    }

    for (const image of entry.images) {
      const base = { from: entry.from, to: entry.to, ...image };
      const { artifacts, missing } = await collectImage(
        db,
        source.repository.id,
        image.digest,
      );
      if (missing.length > 0) {
        outcomes.push({
          ...base,
          skipped: `source lacks ${missing.length} referenced blob(s)`,
        });
        continue;
      }
      if (!apply || !target) {
        outcomes.push({ ...base, rows: artifacts.length, tagged: true });
        continue;
      }

      const repositoryId = target.repository.id;
      const inserted = await db
        .insert(artifactTable)
        .values(
          artifacts.map((a) => ({
            repositoryId,
            digest: a.digest,
            size: a.size,
            mediaType: a.mediaType,
            content: a.content,
            storagePath: a.storagePath,
            subject: a.subject,
          })),
        )
        .onConflictDoNothing({
          target: [artifactTable.repositoryId, artifactTable.digest],
        })
        .returning({ id: artifactTable.id });

      const [manifest] = await db
        .select({ id: artifactTable.id })
        .from(artifactTable)
        .where(
          and(
            eq(artifactTable.repositoryId, repositoryId),
            eq(artifactTable.digest, image.digest),
          ),
        )
        .limit(1);
      const tagged = manifest
        ? (
            await db
              .insert(tagTable)
              .values({
                repositoryId,
                artifactId: manifest.id,
                name: image.tag,
              })
              .onConflictDoNothing({
                target: [tagTable.repositoryId, tagTable.name],
              })
              .returning({ id: tagTable.id })
          ).length > 0
        : false;
      outcomes.push({ ...base, rows: inserted.length, tagged });
    }
  }
  return outcomes;
};

const main = async (): Promise<void> => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const planPath = process.argv[2];
  if (!planPath) {
    throw new Error("usage: copyImages.ts <plan.json> [--apply]");
  }
  const apply = process.argv.includes("--apply");
  const plan = parsePlan(JSON.parse(readFileSync(planPath, "utf8")));

  const pool = new Pool({ connectionString });
  const db = drizzle({ client: pool, casing: "snake_case" });
  try {
    const outcomes = await copyImages(db, plan, { apply });
    for (const outcome of outcomes) {
      // biome-ignore lint/suspicious/noConsole: script output
      console.log(JSON.stringify(outcome));
    }
    const skipped = outcomes.filter((o) => "skipped" in o).length;
    // biome-ignore lint/suspicious/noConsole: script output
    console.log(
      `${apply ? "copied" : "would copy"} ${outcomes.length - skipped} image(s), skipped ${skipped}${apply ? "" : " (dry run; pass --apply to write)"}`,
    );
  } finally {
    await pool.end();
  }
};

if (import.meta.main) {
  await main();
}
