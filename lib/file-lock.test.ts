import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withFileLock } from "./file-lock"
test("kernel lock excludes another process and is released after errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-lock-test-"))
  const path = join(directory, "lock")
  try {
    await expect(withFileLock(path, async () => {
      expect(spawnSync("flock", ["-n", path, "true"]).status).toBe(1)
      throw new Error("action failed")
    })).rejects.toThrow("action failed")
    expect(spawnSync("flock", ["-n", path, "true"]).status).toBe(0)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
