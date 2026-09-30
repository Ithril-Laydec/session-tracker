import { expect, test } from "bun:test"
import { METADATA_KEY, readStoredState, type SourceSession } from "./model"
import { createTracker } from "./tracker"

function source(directoryPriority: unknown, owner = "root"): SourceSession {
  return { id: "root", directory: "/new-location", title: "Title", metadata: { [METADATA_KEY]: {
    schemaVersion: 1, sessionID: owner, lifecycle: "stashed", priority: 4, directoryPriority,
  } } }
}

test("stored state retains the preference's original directory even after moving a conversation", () => {
  const directoryPriority = { directory: "/original", revision: 2, value: 0 }
  expect(readStoredState(source(directoryPriority))).toEqual({
    schemaVersion: 1, sessionID: "root", lifecycle: "stashed", priority: 4, directoryPriority,
  })
})

test("invalid preferences are rejected, while copied parent metadata does not establish a preference", () => {
  for (const directoryPriority of [null, { directory: "relative", revision: 1, value: 0 },
    { directory: "/original", revision: 0, value: 0 }, { directory: "/original", revision: 1, value: -1 }]) {
    expect(() => readStoredState(source(directoryPriority))).toThrow("Unsupported")
  }
  expect(readStoredState(source({ directory: "/original", revision: 1, value: 10 }, "parent"))).toBeUndefined()
  expect(readStoredState(source(undefined))).toEqual({ schemaVersion: 1, sessionID: "root", lifecycle: "stashed", priority: 4 })
})

test("OpenCode runtime lifecycle and terminal writes retain directory preferences", async () => {
  const directoryPriority = { directory: "/original", revision: 2, value: 0 }
  const session = source(directoryPriority)
  const tracker = createTracker({
    get: async () => structuredClone(session),
    updateMetadata: async (_id, metadata) => { session.metadata = structuredClone(metadata) },
    live: async () => ({ statuses: {}, permissions: [], questions: [] }),
  })
  await tracker.open("root")
  await tracker.setLifecycle("root", "open")
  await tracker.close("root", "archived")
  expect(readStoredState(session)).toMatchObject({ lifecycle: "archived", terminal: "closed", directoryPriority })
})
