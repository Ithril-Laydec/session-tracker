import { afterEach, expect, test } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionKey } from "./client"
import { sortPriorityListing, type ListingRow } from "./listing"
import { changePriorityOrder, projectPriorityIntent, recoverPriorityIntent } from "./priorities"

const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const row = (sessionID: string, priority: number, client?: "codex"): ListingRow => ({
  sessionID, ...(client ? { client } : {}), schemaVersion: 1, title: sessionID, directory: "/project", updatedAt: 1,
  lifecycle: "open", terminal: "open", priority, lastActivityAt: null, degraded: false, activity: "stopped", live: true, slot: 1, slots: [1],
})

test("cross-client priority intent survives a partial write and projects a complete read-only order before idempotent recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-priority-")); temporary.push(directory)
  const paths = { databasePath: join(directory, "opencode.db"), codexDatabasePath: join(directory, "state_5.sqlite"), journalPath: join(directory, "intent.json") }
  const rows = [row("same", 1), row("same", 0, "codex")]
  const load = async () => structuredClone(rows)
  let first = true
  const write = async (updates: readonly { sessionID: string; client: "opencode" | "codex"; priority: number; expectedPriority?: number }[]) => {
    for (const update of updates) {
      const stored = rows.find((candidate) => sessionKey(candidate) === sessionKey(update))!
      expect([update.expectedPriority, update.priority]).toContain(stored.priority)
      stored.priority = update.priority
      if (first) { first = false; throw new Error("interrupted between stores") }
    }
  }
  let failure: unknown
  try { await changePriorityOrder({ ...paths, key: "codex:same", direction: "up", expected: await load(), load, apply: write }) }
  catch (error) { failure = error }
  expect((failure as Error).message).toContain("interrupted")
  expect(existsSync(paths.journalPath)).toBe(true)
  expect(statSync(paths.journalPath).mode & 0o777).toBe(0o600)
  expect(rows.map((entry) => entry.priority)).toEqual([1, 1])
  const projected = projectPriorityIntent(rows, paths)
  expect(projected.map((entry) => entry.priority)).toEqual([0, 1])
  expect(rows.map((entry) => entry.priority)).toEqual([1, 1])
  await recoverPriorityIntent(paths.journalPath, write)
  expect(rows.map((entry) => entry.priority)).toEqual([0, 1])
  expect(existsSync(paths.journalPath)).toBe(false)
  await recoverPriorityIntent(paths.journalPath, write)
})

test("stale priority lists are rejected before any intent or metadata is written", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-priority-stale-")); temporary.push(directory)
  const journalPath = join(directory, "intent.json")
  let writes = 0, failure: unknown
  try {
    await changePriorityOrder({ databasePath: join(directory, "opencode.db"), journalPath, key: "one", direction: "down",
      expected: [row("one", 2), row("two", 1)], load: async () => [row("one", 3), row("two", 1)], apply: async () => { writes++ } })
  } catch (error) { failure = error }
  expect((failure as Error).message).toContain("cambió")
  expect(writes).toBe(0)
  expect(existsSync(journalPath)).toBe(false)
})

test.each(["opencode", "codex"] as const)("%s priority can reach 10 with five conversations and survives a returning priority 8", async (client) => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-priority-unbounded-")); temporary.push(directory)
  const paths = { databasePath: join(directory, "opencode.db"), codexDatabasePath: join(directory, "state_5.sqlite"), journalPath: join(directory, "intent.json") }
  const leader = row("leader", 5, client === "codex" ? "codex" : undefined)
  const rows = [leader, row("a", 4), row("b", 3, "codex"), row("c", 2), row("d", 1, "codex")]
  const load = async () => structuredClone(rows)
  const apply: NonNullable<Parameters<typeof changePriorityOrder>[0]["apply"]> = async (updates) => {
    for (const update of updates) {
      const stored = rows.find((candidate) => sessionKey(candidate) === sessionKey(update))!
      expect(stored.priority).toBe(update.expectedPriority!)
      expect(update.databasePath).toBe(update.client === "codex" ? paths.codexDatabasePath : paths.databasePath)
      stored.priority = update.priority
    }
  }
  for (let priority = 6; priority <= 10; priority++) {
    await changePriorityOrder({ ...paths, key: sessionKey(leader), direction: "up", expected: await load(), load, apply })
    expect(leader.priority).toBe(priority)
    expect(rows.slice(1).map((entry) => entry.priority)).toEqual([4, 3, 2, 1])
    expect(existsSync(paths.journalPath)).toBe(false)
  }
  rows.push(row("returning", 8, "codex"))
  expect(sortPriorityListing(rows).slice(0, 2).map((entry) => entry.sessionID)).toEqual(["leader", "returning"])
  await changePriorityOrder({ ...paths, key: "codex:d", direction: "up", expected: await load(), load, apply })
  expect(rows.map((entry) => entry.priority)).toEqual([10, 4, 3, 1, 2, 8])
  expect(sortPriorityListing(rows).map((entry) => entry.sessionID)).toEqual(["leader", "returning", "a", "b", "d", "c"])
})

test("overflow cannot create a journal or touch either client's metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-priority-overflow-")); temporary.push(directory)
  const journalPath = join(directory, "intent.json")
  const rows = [row("highest", Number.MAX_SAFE_INTEGER, "codex")]
  let writes = 0, failure: unknown
  try {
    await changePriorityOrder({ databasePath: join(directory, "opencode.db"), codexDatabasePath: join(directory, "state_5.sqlite"),
      journalPath, key: "codex:highest", direction: "up", expected: rows, load: async () => rows,
      apply: async () => { writes++ } })
  } catch (error) { failure = error }
  expect(failure).toBeInstanceOf(Error)
  expect(writes).toBe(0)
  expect(existsSync(journalPath)).toBe(false)
})
