import { describe, expect, test } from "bun:test";

import { artifactFactory } from "test/factories/artifact.factory";
import { namespaceFactory } from "test/factories/namespace.factory";
import { repositoryFactory } from "test/factories/repository.factory";
import { setupTestContext } from "test/setup/testContext";

import { scanResultTable, tagTable } from "lib/db/schema";

const ctx = setupTestContext();

/**
 * Runs in a child process: `protectRoutes` is frozen when env.config loads, and
 * the test preload forces it on, so an instance with `PROTECT_ROUTES` off can
 * only be built in a fresh process. The child builds the schema the server
 * would and prints the query result as JSON
 */
const CHILD = `
import { makeSchema } from "postgraphile";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { createGraphilePreset } from "lib/config/graphile.config";
import * as schema from "lib/db/schema";
import { createTestGraphQLClient } from "test/util/graphqlClient";

const connectionString = process.env.DATABASE_URL;
const pool = new Pool({ connectionString });
const db = drizzle(pool, { schema, casing: "snake_case" });
globalThis.__TEST_SCHEMA__ = (await makeSchema(createGraphilePreset(connectionString))).schema;

const result = await createTestGraphQLClient({ pool, db, observer: null }).execute(process.env.QUERY);
await pool.end();
console.log(JSON.stringify(result));
`;

/** Execute a query against a schema built with `PROTECT_ROUTES` off */
const executeUnprotected = async (query: string) => {
  const child = Bun.spawn([process.execPath, "-e", CHILD], {
    cwd: `${import.meta.dir}/../../..`,
    env: {
      ...process.env,
      PROTECT_ROUTES: "false",
      DATABASE_URL: globalThis.__TEST_CONTAINER_CONNECTION_STRING__,
      QUERY: query,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${stderr}`);

  const lastLine = stdout.trim().split("\n").at(-1) ?? "null";
  return JSON.parse(lastLine);
};

describe("an instance without PROTECT_ROUTES", () => {
  test("reads a repository's artifacts, tags and scan results with it", async () => {
    const namespace = await namespaceFactory.create(ctx.db, {
      name: "self-host",
      organizationId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
    });
    const repository = await repositoryFactory.create(ctx.db, {
      namespaceId: namespace.id,
      name: "private-repo",
      isPublic: false,
    });
    const artifact = await artifactFactory.create(ctx.db, {
      repositoryId: repository.id,
    });
    await ctx.db.insert(tagTable).values({
      repositoryId: repository.id,
      artifactId: artifact.id,
      name: "latest",
    });
    await ctx.db.insert(scanResultTable).values({
      artifactId: artifact.id,
      status: "completed",
    });

    const result = await executeUnprotected(/* GraphQL */ `
      {
        repositories {
          nodes {
            rowId
            artifacts { nodes { rowId scanResults { totalCount } } }
            tags { totalCount }
          }
        }
        artifacts { totalCount }
        tags { totalCount }
        scanResults { totalCount }
      }
    `);

    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      repositories: {
        nodes: [
          {
            rowId: repository.id,
            artifacts: {
              nodes: [{ rowId: artifact.id, scanResults: { totalCount: 1 } }],
            },
            tags: { totalCount: 1 },
          },
        ],
      },
      artifacts: { totalCount: 1 },
      tags: { totalCount: 1 },
      scanResults: { totalCount: 1 },
    });
  }, 60_000);
});
