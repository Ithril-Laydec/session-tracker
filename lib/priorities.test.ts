import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionKey } from "./client"
import { sortPriorityListing, type ListingRow } from "./listing"
import { projectDirectoryPriorities, sameDirectoryPriority } from "./directory-priority"
import { changePriorityOrder, projectPriorityIntent, recoverPriorityIntent } from "./priorities"

type Apply = NonNullable<Parameters<typeof changePriorityOrder>[0]["apply"]>
const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const row = (sessionID: string, priority: number, client?: "codex", directory = `/projects/${sessionID}`): ListingRow => ({
  sessionID, ...(client ? { client } : {}), schemaVersion: 1, title: sessionID, directory, updatedAt: 1,
  lifecycle: "open", terminal: "open", priority, lastActivityAt: null, degraded: false, activity: "stopped", live: true, slot: 1, slots: [1],
})

async function fixture(rows: ListingRow[]) {
  const directory = await mkdtemp(join(tmpdir(), "tracker-directory-priority-")); temporary.push(directory)
  const paths = { databasePath: join(directory, "opencode.db"), codexDatabasePath: join(directory, "state_5.sqlite"), journalPath: join(directory, "intent.json") }
  const load = async () => structuredClone(rows)
  const write: Apply = async (updates) => {
    for (const update of updates) {
      const stored = rows.find((candidate) => sessionKey(candidate) === sessionKey(update))!
      const expected = stored.priority === update.expectedPriority && sameDirectoryPriority(stored.directoryPriority, update.expectedDirectoryPriority)
      const replay = stored.priority === update.priority && sameDirectoryPriority(stored.directoryPriority, update.directoryPriority)
      expect(expected || replay).toBe(true)
      expect(update.databasePath).toBe(update.client === "codex" ? paths.codexDatabasePath : paths.databasePath)
      stored.priority = update.priority
      if (update.directoryPriority) stored.directoryPriority = structuredClone(update.directoryPriority)
    }
  }
  const move = async (directory: string, direction: "up" | "down", apply = write) =>
    changePriorityOrder({ ...paths, directory, direction, expected: projectDirectoryPriorities(await load()).filter((entry) => entry.terminal === "open"), load, apply })
  return { paths, load, write, move }
}

test("a directory shared by both clients gets one preference; pending reads also cover newly opened conversations", async () => {
  const rows = [row("same", 5, undefined, "/idea"), row("same", 2, "codex", "/idea")]
  const f = await fixture(rows)
  let first = true, failure: unknown
  const interrupted: Apply = async (updates) => {
    for (const update of updates) {
      await f.write([update])
      if (first) { first = false; throw new Error("interrupted between stores") }
    }
  }
  try { await f.move("/idea", "up", interrupted) } catch (error) { failure = error }
  expect((failure as Error).message).toContain("interrupted")
  expect(existsSync(f.paths.journalPath)).toBe(true)
  expect(JSON.parse(readFileSync(f.paths.journalPath, "utf8")).schemaVersion).toBe(2)
  expect(statSync(f.paths.journalPath).mode & 0o777).toBe(0o600)
  expect(rows.map((entry) => entry.priority)).toEqual([5, 6])
  rows.push(row("new", 0, undefined, "/idea"))
  const before = structuredClone(rows)
  expect(projectPriorityIntent(rows, f.paths).map((entry) => entry.priority)).toEqual([6, 6, 6])
  expect(rows).toEqual(before)
  await recoverPriorityIntent(f.paths.journalPath, f.write)
  expect(projectPriorityIntent(rows, f.paths).map((entry) => entry.priority)).toEqual([6, 6, 6])
  expect(rows[2]!.priority).toBe(0)
  expect(existsSync(f.paths.journalPath)).toBe(false)
  await recoverPriorityIntent(f.paths.journalPath, f.write)
})

test("stale directory priorities fail before recording or writing an intent", async () => {
  const rows = [row("one", 3), row("two", 1)]
  const f = await fixture(rows)
  let writes = 0, failure: unknown
  try {
    await changePriorityOrder({ ...f.paths, directory: "/projects/one", direction: "down",
      expected: [row("one", 2), row("two", 1)], load: f.load, apply: async () => { writes++ } })
  } catch (error) { failure = error }
  expect((failure as Error).message).toContain("cambió")
  expect(writes).toBe(0)
  expect(existsSync(f.paths.journalPath)).toBe(false)
})

test.each(["opencode", "codex"] as const)("%s directory can reach ten with five directories and remains above a returning eight", async (client) => {
  const leader = row("leader", 5, client === "codex" ? "codex" : undefined)
  const rows = [leader, row("a", 4), row("b", 3, "codex"), row("c", 2), row("d", 1, "codex")]
  const f = await fixture(rows)
  for (let priority = 6; priority <= 10; priority++) {
    await f.move(leader.directory, "up")
    expect(leader.priority).toBe(priority)
    expect(rows.slice(1).map((entry) => entry.priority)).toEqual([4, 3, 2, 1])
  }
  rows.push(row("returning", 8, "codex"))
  expect(sortPriorityListing(projectDirectoryPriorities(rows)).slice(0, 2).map((entry) => entry.sessionID)).toEqual(["leader", "returning"])
  await f.move("/projects/d", "up")
  expect(rows.map((entry) => entry.priority)).toEqual([10, 4, 3, 2, 2, 8])
})

test("adjusting a shared directory one point at a time preserves gaps and every other directory", async () => {
  const rows = [row("opencode", 5, undefined, "/idea"), row("codex", 5, "codex", "/idea"),
    row("higher", 9, "codex"), row("lower", 2)]
  const untouched = structuredClone(rows.slice(2))
  const f = await fixture(rows)
  for (const [direction, priority] of [["up", 6], ["up", 7], ["down", 6], ["up", 7], ["up", 8], ["up", 9], ["up", 10]] as const) {
    await f.move("/idea", direction, async (updates) => {
      expect(updates.map((update) => update.sessionID).sort()).toEqual(["codex", "opencode"])
      await f.write(updates)
    })
    expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([priority, priority, 9, 2])
    expect(rows.slice(2)).toEqual(untouched)
  }
})

test("lowering a directory to zero overrides archived history and is inherited by future conversations", async () => {
  const rows = [row("active", 2, undefined, "/idea"), { ...row("history", 9, undefined, "/idea"), lifecycle: "archived" as const, terminal: "closed" as const, live: false }]
  const f = await fixture(rows)
  for (let value = 8; value >= 0; value--) {
    await f.move("/idea", "down")
    expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([value, value])
  }
  expect(rows[1]!.priority).toBe(9)
  rows.push(row("new-codex", 0, "codex", "/idea"))
  expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([0, 0, 0])
  await f.move("/idea", "up")
  expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([1, 1, 1])
  expect(rows[2]!.directoryPriority?.value).toBe(1)
})

test("worktrees and subdirectories stay independent; saved open terminals do not require a live process", async () => {
  const rows = [row("root", 10, undefined, "/project"), row("child", 8, undefined, "/project/child"),
    { ...row("worktree", 4, "codex", "/worktrees/idea"), lifecycle: "stashed" as const, live: false }]
  const f = await fixture(rows)
  await f.move("/worktrees/idea/", "down")
  expect(rows.map((entry) => entry.priority)).toEqual([10, 8, 3])
  expect(rows[2]!.directoryPriority?.directory).toBe("/worktrees/idea")
})

test("conversation arrivals within a displayed directory do not invalidate a directory move", async () => {
  const rows = [row("existing", 10, undefined, "/idea")]
  const f = await fixture(rows)
  const expected = projectDirectoryPriorities(await f.load())
  rows.push(row("new", 0, "codex", "/idea"))
  await changePriorityOrder({ ...f.paths, directory: "/idea", direction: "up", expected, load: f.load, apply: f.write })
  expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([11, 11])
})

test("reusing a moved anchor preserves former directory priorities through chained moves and interrupted writes", async () => {
  const rows = [
    { ...row("moved", 0, undefined, "/b"), directoryPriority: { directory: "/a", revision: 2, value: 0 } },
    { ...row("moved-before", 0, "codex", "/a"), terminal: "closed" as const,
      directoryPriority: { directory: "/c", revision: 1, value: 0 } },
    { ...row("old-a", 9, undefined, "/a"), terminal: "closed" as const },
    { ...row("old-c", 8, "codex", "/c"), terminal: "closed" as const },
  ]
  const f = await fixture(rows)
  expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([0, 0, 0, 0])
  await expect(f.move("/b", "up", async (updates) => {
    await f.write(updates.slice(0, 1))
    throw new Error("interrupted after reusing anchor")
  })).rejects.toThrow("interrupted")
  expect(projectPriorityIntent(rows, f.paths).map((entry) => entry.priority)).toEqual([1, 0, 0, 0])
  await recoverPriorityIntent(f.paths.journalPath, f.write)
  expect(projectDirectoryPriorities(rows).map((entry) => entry.priority)).toEqual([1, 0, 0, 0])
  expect(rows[0]!.directoryPriority?.directory).toBe("/b")
  expect(rows[1]!.directoryPriority?.directory).toBe("/a")
  expect(rows[3]!.directoryPriority?.directory).toBe("/c")
})

test("legacy per-session journal recovery remains supported before directory projection", async () => {
  const rows = [row("old", 1)]
  const f = await fixture(rows)
  writeFileSync(f.paths.journalPath, JSON.stringify({ schemaVersion: 1, updates: [{
    client: "opencode", databasePath: f.paths.databasePath, sessionID: "old", priority: 2, expectedPriority: 1,
  }] }))
  expect(projectPriorityIntent(rows, f.paths)[0]!.priority).toBe(2)
  await recoverPriorityIntent(f.paths.journalPath, f.write)
  expect(rows[0]!.priority).toBe(2)
  expect(existsSync(f.paths.journalPath)).toBe(false)
})

test("overflow and failed catalog loads leave the journal and metadata untouched", async () => {
  const rows = [row("highest", Number.MAX_SAFE_INTEGER, "codex")]
  const f = await fixture(rows)
  let writes = 0, failure: unknown
  try {
    await f.move(rows[0]!.directory, "up", async () => { writes++ })
  } catch (error) { failure = error }
  expect(failure).toBeInstanceOf(Error)
  expect(writes).toBe(0)
  expect(existsSync(f.paths.journalPath)).toBe(false)
  await expect(changePriorityOrder({ ...f.paths, directory: rows[0]!.directory, direction: "up", expected: rows,
    load: async () => { throw new Error("catalog unavailable") }, apply: async () => { writes++ } })).rejects.toThrow("catalog unavailable")
  expect(writes).toBe(0)
  expect(existsSync(f.paths.journalPath)).toBe(false)
})
