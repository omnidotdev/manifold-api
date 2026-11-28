import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { artifactTable, repositoryTable, tagTable } from "lib/db/schema";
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
  await namespaceFactory.create(getDb(), { name: "fractal-matterforge" });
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
    const outcomes = await copyImages(db(), PLAN, { apply: false });
    expect(outcomes).toEqual([
      {
        from: "omni/website",
        to: "fractal-matterforge/website",
        digest: MANIFEST,
        tag: "abc1234",
        rows: 3,
        tagged: true,
      },
    ]);
    const artifacts = await getDb().select().from(artifactTable);
    expect(artifacts).toHaveLength(3);
  });

  test("applied, the image resolves in the target and the source is untouched", async () => {
    const { source } = await seed();
    const outcomes = await copyImages(db(), PLAN, { apply: true });
    expect(outcomes[0]).toMatchObject({ rows: 3, tagged: true });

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
    const again = await copyImages(db(), PLAN, { apply: true });
    expect(again[0]).toMatchObject({ rows: 0, tagged: false });
    expect(await getDb().select().from(artifactTable)).toHaveLength(6);
  });

  test("an image missing a referenced blob is skipped, not copied half", async () => {
    await seed({ withLayer: false });
    const outcomes = await copyImages(db(), PLAN, { apply: true });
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
      { apply: true },
    );
    expect(outcomes[0]).toMatchObject({ skipped: "target namespace not found" });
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
