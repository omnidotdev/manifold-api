// Load-time test database location, imported first so it wins over ES import
// hoisting (modules that freeze DATABASE_URL at import then see this run's
// container)
import "./setup/testDatabaseUrl";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Set env vars before importing modules that read them at load time
process.env.PROTECT_ROUTES = "true";
process.env.BLOB_STORAGE_DIR = mkdtempSync(
  join(tmpdir(), "manifold-blob-test-"),
);

import { makeSchema } from "postgraphile";

import { createGraphilePreset } from "lib/config/graphile.config";

import { createTestDatabase } from "./setup/createTestDatabase";
import { mswServer } from "./setup/mswServer";
import {
  cleanupOrphanedContainers,
  startPostgresContainer,
  stopPostgresContainer,
} from "./setup/startPostgresContainer";

import type { GraphQLSchema } from "graphql";
import type { TestDatabase } from "./setup/createTestDatabase";

declare global {
  var __TEST_DATABASE__: TestDatabase;
  var __TEST_CONTAINER_CONNECTION_STRING__: string;
  var __TEST_SCHEMA__: GraphQLSchema;
  var __TEST_CLEANUP_IN_PROGRESS__: boolean;
}

/**
 * Cleanup handler for test environment teardown.
 */
const cleanup = async () => {
  if (globalThis.__TEST_CLEANUP_IN_PROGRESS__) return;
  globalThis.__TEST_CLEANUP_IN_PROGRESS__ = true;

  console.log("\n[preload] Cleaning up test environment...");

  // Clean up temp blob storage directory
  if (process.env.BLOB_STORAGE_DIR) {
    rmSync(process.env.BLOB_STORAGE_DIR, { recursive: true, force: true });
  }

  mswServer.close();

  if (globalThis.__TEST_DATABASE__) {
    await globalThis.__TEST_DATABASE__.cleanup();
  }

  await stopPostgresContainer();

  console.log("[preload] Test cleanup complete.\n");
};

/**
 * Global test preload - runs once before all test files.
 * Starts PostgreSQL container and runs migrations.
 *
 * This uses top-level await to ensure setup completes before any tests run.
 */

// Clean up any orphaned containers from previous test runs
console.log("[preload] Checking for orphaned test containers...");
await cleanupOrphanedContainers();

console.log("[preload] Starting PostgreSQL test container...");

const container = await startPostgresContainer();
const connectionString = container.getConnectionUri();

globalThis.__TEST_CONTAINER_CONNECTION_STRING__ = connectionString;
process.env.DATABASE_URL = connectionString;

console.log("[preload] Running database migrations...");
const testDb = await createTestDatabase(connectionString);
globalThis.__TEST_DATABASE__ = testDb;

console.log("[preload] Building GraphQL schema...");
const { schema } = await makeSchema(createGraphilePreset(connectionString));
globalThis.__TEST_SCHEMA__ = schema;

console.log("[preload] Starting MSW server...");
mswServer.listen({ onUnhandledRequest: "error" });

console.log("[preload] Test environment ready.\n");

/**
 * Register cleanup handlers for various exit scenarios.
 */
process.on("beforeExit", cleanup);
process.on("SIGINT", async () => {
  await cleanup();
  process.exit(130);
});
process.on("SIGTERM", async () => {
  await cleanup();
  process.exit(143);
});
