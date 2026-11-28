import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { ociRouter } from "lib/oci";
import { storage } from "lib/storage";
import { namespaceFactory, repositoryFactory } from "test/factories";

const BASE = "http://test";

const connUrl = new URL(globalThis.__TEST_CONTAINER_CONNECTION_STRING__);
process.env.PGHOST = connUrl.hostname;
process.env.PGPORT = connUrl.port;
process.env.PGDATABASE = connUrl.pathname.slice(1);
process.env.PGUSER = connUrl.username;
process.env.PGPASSWORD = connUrl.password;

const getDb = () => globalThis.__TEST_DATABASE__.db;

const app = new Elysia().use(ociRouter);

const digestOf = (bytes: Uint8Array) => {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return `sha256:${hasher.digest("hex")}`;
};

/** Start an upload to `repo` and finish it with one PUT of `body`, declaring `digest` */
const upload = async (repo: string, body: Uint8Array<ArrayBuffer>, digest: string) => {
  const started = await app.handle(
    new Request(`${BASE}/v2/library/${repo}/blobs/uploads/`, {
      method: "POST",
    }),
  );
  expect(started.status).toBe(202);
  const location = started.headers.get("location");
  return app.handle(
    new Request(`${BASE}${location}?digest=${digest}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body,
    }),
  );
};

/** Upload `body` in one PATCH chunk, then complete with an empty PUT */
const uploadChunked = async (
  repo: string,
  body: Uint8Array<ArrayBuffer>,
  digest: string,
) => {
  const started = await app.handle(
    new Request(`${BASE}/v2/library/${repo}/blobs/uploads/`, {
      method: "POST",
    }),
  );
  const location = started.headers.get("location");
  await app.handle(
    new Request(`${BASE}${location}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/octet-stream" },
      body,
    }),
  );
  return app.handle(
    new Request(`${BASE}${location}?digest=${digest}`, { method: "PUT" }),
  );
};

describe("OCI upload integrity", () => {
  const layer = new TextEncoder().encode("a layer another project owns");
  const layerDigest = digestOf(layer);
  const forged = new TextEncoder().encode("something else entirely");

  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE TABLE upload_session, artifact, tag, repository, namespace CASCADE`,
    );
    const ns = await namespaceFactory.create(getDb(), { name: "library" });
    for (const name of ["owner", "intruder"]) {
      await repositoryFactory.create(getDb(), {
        namespaceId: ns.id,
        name,
        isPublic: true,
        artifactType: "container",
      });
    }
    expect((await upload("owner", layer, layerDigest)).status).toBe(201);
  });

  for (const [how, send] of [
    ["one PUT", upload],
    ["chunks", uploadChunked],
  ] as const) {
    test(`declaring a stored digest with other bytes (${how}) neither replaces nor deletes it`, async () => {
      const response = await send("intruder", forged, layerDigest);
      expect(response.status).toBe(400);

      const stored = await storage.get(layerDigest);
      expect(stored && new TextDecoder().decode(stored)).toBe(
        "a layer another project owns",
      );
      const pulled = await app.handle(
        new Request(`${BASE}/v2/library/owner/blobs/${layerDigest}`),
      );
      expect(pulled.status).toBe(200);
      expect(await pulled.text()).toBe("a layer another project owns");
    });
  }

  test("uploading a stored digest's real bytes links it without rewriting", async () => {
    const response = await upload("intruder", layer, layerDigest);
    expect(response.status).toBe(201);
    const pulled = await app.handle(
      new Request(`${BASE}/v2/library/intruder/blobs/${layerDigest}`),
    );
    expect(await pulled.text()).toBe("a layer another project owns");
  });

  test("a new digest with a mismatch leaves nothing behind", async () => {
    const fresh = new TextEncoder().encode("a brand new layer");
    const freshDigest = digestOf(fresh);
    const response = await upload("intruder", forged, freshDigest);
    expect(response.status).toBe(400);
    expect(await storage.exists(freshDigest)).toBe(false);
  });
});
