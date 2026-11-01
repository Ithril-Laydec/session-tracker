import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setPriorities } from "./actions"
import { setCodexPriorities } from "./codex/store"
import { setClaudePriorities } from "./claude/store"
import { priorityUpdateMatches, type PriorityUpdate } from "./priority-updates"

test("all native stores reject malformed shared priority intents before creating or touching their databases", async () => {
  const root = await mkdtemp(join(tmpdir(), "tracker-priority-contract-"))
  const invalid: PriorityUpdate[][] = [
    [{ sessionID: "root", priority: -1 }],
    [{ sessionID: "root", priority: 1, expectedPriority: -1 }],
    [
      { sessionID: "root", priority: 1 },
      { sessionID: "root", priority: 2 },
    ],
    [
      {
        sessionID: "root",
        priority: 1,
        directoryPriority: { directory: "/project", revision: 1, value: 2 },
      },
    ],
    [
      {
        sessionID: "root",
        priority: 1,
        expectedDirectoryPriority: {
          directory: "/project",
          revision: -1,
          value: 0,
        },
      },
    ],
  ]
  try {
    for (const [client, save] of [
      ["opencode", setPriorities],
      ["codex", setCodexPriorities],
      ["claude", setClaudePriorities],
    ] as const) {
      const path = join(root, `${client}.sqlite`)
      for (const updates of invalid)
        await expect(
          Promise.resolve().then(() => save(path, updates)),
        ).rejects.toThrow()
      expect(existsSync(path)).toBe(false)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("shared priority replay permits expected and already committed stamps, rejecting external edits", () => {
  const oldStamp = { directory: "/project", revision: 1, value: 2 }
  const newStamp = { directory: "/project", revision: 2, value: 3 }
  const update = {
    sessionID: "root",
    priority: 3,
    expectedPriority: 2,
    expectedDirectoryPriority: oldStamp,
    directoryPriority: newStamp,
  }
  expect(
    priorityUpdateMatches({ priority: 2, directoryPriority: oldStamp }, update),
  ).toBe(true)
  expect(
    priorityUpdateMatches({ priority: 3, directoryPriority: newStamp }, update),
  ).toBe(true)
  expect(
    priorityUpdateMatches(
      { priority: 3, directoryPriority: { ...newStamp, revision: 3 } },
      update,
    ),
  ).toBe(false)
  expect(
    priorityUpdateMatches({ priority: 7, directoryPriority: oldStamp }, update),
  ).toBe(false)
})
