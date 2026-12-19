import { describe, expect, it } from "bun:test";

import { currentOwner, ownerLabels } from "./containerOwner";
import { CONTAINER_LABEL } from "./testDatabaseUrl";

/** Whether a process with this pid is still running, as older checkouts check */
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The orphan check of checkouts that predate the owner labels: they list
 * `{{.ID}} {{.Label "<CONTAINER_LABEL>"}}` and remove any container whose
 * label is not a running pid
 */
const isOrphanedBeforeOwnerLabels = (labelValue: string): boolean => {
  const pid = Number(labelValue);

  return !Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid);
};

describe("older checkouts' cleanup", () => {
  it("sees this run's container as live, never as an orphan", () => {
    const labels = ownerLabels(CONTAINER_LABEL, currentOwner());

    expect(labels[CONTAINER_LABEL]).toBe(String(process.pid));
    expect(isOrphanedBeforeOwnerLabels(labels[CONTAINER_LABEL] ?? "")).toBe(
      false,
    );
  });
});
