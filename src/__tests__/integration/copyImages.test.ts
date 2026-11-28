import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  artifactTable,
  namespaceTable,
  repositoryTable,
  tagTable,
} from "lib/db/schema";
import {
  copyImages,
  parsePlan,
  referencedDigests,
} from "scripts/registry/copyImages";
import {
  artifactFactory,
  namespaceFactory,
  repositoryFactory,
} from "test/factories";

const getDb = () => globalThis.__TEST_DATABASE__.db;

// biome-ignore lint/suspicious/noExplicitAny: the script takes any drizzle client
const db = () => getDb() as any;

const digest = (c: string) => `sha256:${c.repeat(64)}`;

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";
const TARGET = { namespacePrefix: "fractal-", organizationId: PLATFORM_ORG };
const CONFIG = digest("c");
const LAYER = digest("d");
const MANIFEST = digest("e");

/** A one-layer image in `repositoryId`, tagged `tag` */
const seedImage = async (repositoryId: string, tag: string, withLayer = true) => {
  await artifactFactory.create(getDb(), {
    repositoryId,
    digest: CONFIG,
    size: 10,
    mediaType: "application/vnd.oci.image.config.v1+json",
    content: null,
    storagePath: "blobs/c",
  });
  if (withLayer) {
    await artifactFactory.create(getDb(), {
      repositoryId,
      digest: LAYER,
      size: 100,
      mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
      content: null,
      storagePath: "blobs/d",
    });
  }
  const manifest = await artifactFactory.create(getDb(), {
    repositoryId,
    digest: MANIFEST,
    size: 300,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    content: JSON.stringify({
      schemaVersion: 2,
      config: { digest: CONFIG },
      layers: [{ digest: LAYER }],
    }),
  });
  await getDb()
    .insert(tagTable)
    .values({ repositoryId, artifactId: manifest.id, name: tag });
};

const seed = async ({ withLayer = true } = {}) => {
  const omni = await namespaceFactory.create(getDb(), { name: "omni" });
  const source = await repositoryFactory.create(getDb(), {
    namespaceId: omni.id,
    name: "website",
    artifactType: "container",
    isPublic: false,
  });
  await seedImage(source.id, "abc1234", withLayer);
  await namespaceFactory.create(getDb(), {
    name: "fractal-matterforge",
    organizationId: PLATFORM_ORG,
  });
  return { source };
};

const PLAN = parsePlan([
  {
    from: "omni/website",
    to: "fractal-matterforge/website",
    images: [{ digest: MANIFEST, tag: "abc1234" }],
  },
]);

const rowsIn = async (name: string) => {
  const [repository] = await getDb()
    .select()
    .from(repositoryTable)
    .where(eq(repositoryTable.name, name));
  return repository;
};

describe("copyImages", () => {
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE tag, artifact, repository, namespace CASCADE`,
    );
  });

  test("a dry run reports the copy and writes nothing", async () => {
    await seed();
    const outcomes = await copyImages(db(), PLAN, { apply: false, target: TARGET });
    expect(outcomes).toEqual([
      {
        from: "omni/website",
        to: "fractal-matterforge/website",
        digest: MANIFEST,
        tag: "abc1234",
        rows: 3,
        tagged: "created",
      },
    ]);
    const artifacts = await getDb().select().from(artifactTable);
    expect(artifacts).toHaveLength(3);
  });

  test("applied, the image resolves in the target and the source is untouched", async () => {
    const { source } = await seed();
    const outcomes = await copyImages(db(), PLAN, { apply: true, target: TARGET });
    expect(outcomes[0]).toMatchObject({ rows: 3, tagged: "created" });

    const all = await getDb().select().from(artifactTable);
    expect(all).toHaveLength(6);
    const target = all.filter((a) => a.repositoryId !== source.id);
    expect(target.map((a) => a.digest).sort()).toEqual(
      [CONFIG, LAYER, MANIFEST].sort(),
    );
    // the same stored blobs, never copies of them
    expect(target.find((a) => a.digest === LAYER)?.storagePath).toBe("blobs/d");

    const tags = await getDb().select().from(tagTable);
    expect(tags.map((t) => t.name).sort()).toEqual(["abc1234", "abc1234"]);
    expect((await rowsIn("website"))?.isPublic).toBe(false);

    // running it again changes nothing
    const again = await copyImages(db(), PLAN, { apply: true, target: TARGET });
    expect(again[0]).toMatchObject({ rows: 0, tagged: "existing" });
    expect(await getDb().select().from(artifactTable)).toHaveLength(6);
  });

  test("an image missing a referenced blob is skipped, not copied half", async () => {
    await seed({ withLayer: false });
    const outcomes = await copyImages(db(), PLAN, { apply: true, target: TARGET });
    expect(outcomes[0]).toMatchObject({
      skipped: "source lacks 1 referenced blob(s)",
    });
    expect(await getDb().select().from(artifactTable)).toHaveLength(2);
  });

  test("a missing target namespace is never created", async () => {
    await seed();
    const outcomes = await copyImages(
      db(),
      parsePlan([
        {
          from: "omni/website",
          to: "fractal-nobody/website",
          images: [{ digest: MANIFEST, tag: "abc1234" }],
        },
      ]),
      { apply: true, target: TARGET },
    );
    expect(outcomes[0]).toMatchObject({ skipped: "target namespace not found" });
  });

  test("the copied tag keeps the source tag's age", async () => {
    const { source } = await seed();
    const old = "2026-01-02T03:04:05.000Z";
    await getDb()
      .update(tagTable)
      .set({ createdAt: old, updatedAt: old })
      .where(eq(tagTable.repositoryId, source.id));
    await copyImages(db(), PLAN, { apply: true, target: TARGET });
    const tags = await getDb().select().from(tagTable);
    const target = tags.find((t) => t.repositoryId !== source.id);
    expect(target?.updatedAt).toBeDefined();
    expect(new Date(target?.updatedAt ?? 0).toISOString()).toBe(old);
  });

  test("a tag the target uses for another image skips that image", async () => {
    await seed();
    // the target already tags a different image abc1234
    const [targetNs] = await getDb()
      .select()
      .from(namespaceTable)
      .where(eq(namespaceTable.name, "fractal-matterforge"));
    const targetRepo = await repositoryFactory.create(getDb(), {
      namespaceId: targetNs!.id,
      name: "website",
      artifactType: "container",
      isPublic: false,
    });
    const other = await artifactFactory.create(getDb(), {
      repositoryId: targetRepo.id,
      digest: digest("f"),
      size: 1,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      content: "{}",
    });
    await getDb()
      .insert(tagTable)
      .values({ repositoryId: targetRepo.id, artifactId: other.id, name: "abc1234" });

    for (const apply of [false, true]) {
      const outcomes = await copyImages(db(), PLAN, { apply, target: TARGET });
      expect(outcomes[0]).toMatchObject({
        skipped: "the target already uses this tag for another image",
      });
    }
    expect(await getDb().select().from(artifactTable)).toHaveLength(4);
  });

  test("never copies outside the target prefix or into another organization", async () => {
    await seed();
    await namespaceFactory.create(getDb(), {
      name: "fractal-elsewhere",
      organizationId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    });
    await namespaceFactory.create(getDb(), {
      name: "brian",
      organizationId: PLATFORM_ORG,
    });
    for (const [to, reason] of [
      ["fractal-elsewhere/website", "target namespace belongs to another organization"],
      ["brian/website", "target namespace is outside the target prefix"],
    ] as const) {
      const outcomes = await copyImages(
        db(),
        parsePlan([
          { from: "omni/website", to, images: [{ digest: MANIFEST, tag: "abc1234" }] },
        ]),
        { apply: true, target: TARGET },
      );
      expect(outcomes[0]).toMatchObject({ skipped: reason });
    }
    expect(await getDb().select().from(artifactTable)).toHaveLength(3);
  });

  test("a malformed plan is refused before anything runs", () => {
    for (const plan of [
      {},
      [{ from: "omni/website", to: "omni/website", images: [] }],
      [{ from: "website", to: "fractal-x/website", images: [] }],
      [{ from: "omni/a", to: "fractal-x/a", images: [{ digest: "latest", tag: "x" }] }],
      [{ from: "omni/a", to: "fractal-x/a", images: [{ digest: MANIFEST, tag: "-bad" }] }],
    ]) {
      expect(() => parsePlan(plan)).toThrow();
    }
  });

  test("references are read from manifests and indexes", () => {
    expect(
      referencedDigests(
        JSON.stringify({ manifests: [{ digest: "a" }, { digest: "b" }] }),
      ),
    ).toEqual(["a", "b"]);
    expect(referencedDigests("not json")).toEqual([]);
    expect(referencedDigests(null)).toEqual([]);
  });
});
