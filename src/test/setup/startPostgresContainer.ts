// TODO: Switch back to testcontainers once Bun compatibility is confirmed
// @see https://github.com/testcontainers/testcontainers-node/issues/807
// The issue is marked resolved but still hangs with Bun as of testcontainers v11.11.0

import {
  OWNER_LABEL_SUFFIXES,
  currentOwner,
  isOrphanedContainer,
} from "./containerOwner";
import {
  POSTGRES_CONTAINER_PORT,
  assertContainerRunning,
  isContainerRunning,
  readPublishedPort,
} from "./containerPort";
import {
  CONTAINER_ID,
  CONTAINER_LABEL,
  POSTGRES_DB,
  POSTGRES_PORT,
  POSTGRES_USER,
  TEST_DATABASE_URL,
} from "./testDatabaseUrl";

interface PostgresContainer {
  getConnectionUri: () => string;
  stop: () => Promise<void>;
}

/**
 * This run's container, started by testDatabaseUrl at load time and tracked
 * from the start, so a setup that fails before the wait still tears it down.
 * The ID names exactly this run's container, so teardown never touches
 * another run's database
 */
let container: PostgresContainer | null = {
  getConnectionUri: () => TEST_DATABASE_URL,
  stop: async () => {
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_ID] });
  },
};

/**
 * Wait for PostgreSQL to be ready to accept connections.
 * Uses pg_isready first, then verifies with an actual query. Both run inside
 * this run's container, by ID, and go over TCP: the image's entrypoint first
 * runs a socket-only server to initialize the database, then restarts it, so
 * a socket check can pass before the server the tests connect to is up. A
 * container that exits fails the wait at once instead of timing out
 */
const waitForPostgres = async (
  containerId: string,
  // initdb alone can take tens of seconds on a loaded machine (several suites
  // starting containers at once), so allow well beyond a quiet start
  timeoutMs = 120_000,
): Promise<void> => {
  const startTime = Date.now();

  const check = (cmd: string[]): boolean =>
    Bun.spawnSync({
      cmd: [
        "docker",
        "exec",
        containerId,
        ...cmd,
        "-h",
        "127.0.0.1",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DB,
        "-p",
        String(POSTGRES_CONTAINER_PORT),
      ],
    }).exitCode === 0;

  // Wait for pg_isready, then verify with an actual query
  for (const cmd of [["pg_isready"], ["psql", "-c", "SELECT 1"]]) {
    while (!check(cmd)) {
      assertContainerRunning(containerId);
      if (Date.now() - startTime >= timeoutMs) {
        throw new Error(`PostgreSQL not ready after ${timeoutMs}ms`);
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
};

/** Whether a process with this pid is still running */
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Clean up this repo's test containers left behind by runs that have exited.
 * Only containers that have exited or died, and running ones whose owner is
 * verifiably gone (started on this host, in this pid namespace, since this
 * boot, by a pid no longer running), are removed, so concurrent runs keep
 * their databases even when they share the Docker daemon from another machine
 * or pid namespace (see containerOwner)
 */
export const cleanupOrphanedContainers = async (): Promise<void> => {
  try {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "ps",
        "-a",
        "--filter",
        `label=${CONTAINER_LABEL}`,
        "--format",
        [
          "{{.ID}}",
          "{{.State}}",
          `{{.Label "${CONTAINER_LABEL}"}}`,
          ...Object.values(OWNER_LABEL_SUFFIXES).map(
            (suffix) => `{{.Label "${CONTAINER_LABEL}.${suffix}"}}`,
          ),
        ].join("\t"),
      ],
    });

    const self = currentOwner();
    const orphanIds = result.stdout
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [
          id = "",
          state = "",
          pid = "",
          host = "",
          pidNamespace = "",
          bootId = "",
        ] = line.split("\t");
        return { id, state, pid, host, pidNamespace, bootId };
      })
      .filter(
        (container) =>
          container.id && isOrphanedContainer(container, self, isProcessAlive),
      )
      .map((container) => container.id);

    if (orphanIds.length > 0) {
      console.log(
        `[preload] Removing ${orphanIds.length} orphaned container(s)...`,
      );
      Bun.spawnSync({
        cmd: ["docker", "rm", "-f", ...orphanIds],
      });
    }
  } catch {
    // Ignore errors - cleanup is best-effort
  }
};

/**
 * Wait for this run's PostgreSQL container to be ready. testDatabaseUrl
 * started it at load time, so `DATABASE_URL` could name its Docker-assigned
 * port before anything froze it; this only waits for it and checks it is
 * still this run's container, on the port Docker reported for it
 */
export const startPostgresContainer = async (): Promise<PostgresContainer> => {
  if (!container) {
    throw new Error("The test database container was already stopped");
  }

  await waitForPostgres(CONTAINER_ID);

  if (
    !isContainerRunning(CONTAINER_ID) ||
    String(readPublishedPort(CONTAINER_ID)) !== POSTGRES_PORT
  ) {
    throw new Error(`Test database container ${CONTAINER_ID} did not stay up`);
  }

  return container;
};

/**
 * Get the running container instance.
 */
export const getContainer = (): PostgresContainer | null => container;

/**
 * Stop the PostgreSQL container.
 */
export const stopPostgresContainer = async (): Promise<void> => {
  if (container) {
    await container.stop();
    container = null;
  }
};
