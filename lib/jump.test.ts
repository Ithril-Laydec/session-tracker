import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compareJumpRows, jumpCandidate, jumpWindows } from "./jump"
import { METADATA_KEY } from "./model"
import type { DesktopPorts, DesktopSnapshot } from "./desktop"
import type { ListingRow } from "./listing"
import { clientOf } from "./client"
import { CODEX_ATTACHMENT_TYPE } from "./codex/store"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

const row = (sessionID: string, activity: ListingRow["activity"], priority = 0, updatedAt = 100): ListingRow => ({
  sessionID, activity, priority, updatedAt, lifecycle: "open", terminal: "open", schemaVersion: 1,
  title: sessionID, directory: "/project", lastActivityAt: null, live: true, degraded: false, slot: null, slots: [],
})

function snapshot(sessionID: string, pid: number, activity: DesktopSnapshot["observation"]["activity"] = "stopped"): DesktopSnapshot {
  return {
    schemaVersion: 1, instanceID: String(pid),
    process: { pid, startTicks: String(pid), bootID: "boot" },
    kitty: { pid: pid + 100, startTicks: String(pid + 100), bootID: "boot" },
    observation: { sessionID, activity, title: sessionID, directory: "/project", lifecycle: "open", terminal: "open", observedAt: 1 },
  }
}

async function fixture(rows: ListingRow[], snapshots: DesktopSnapshot[]) {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-jump-")); directories.push(directory)
  const databasePath = join(directory, "opencode.db")
  const database = new Database(databasePath)
  database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const insert = database.query("INSERT INTO session VALUES (?,NULL,?,?,?,?,?)")
  for (const row of rows.filter((row) => clientOf(row) === "opencode")) insert.run(row.sessionID, row.directory, row.title, JSON.stringify({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: row.sessionID, lifecycle: row.lifecycle, terminal: row.terminal, priority: row.priority, directoryPriority: row.directoryPriority,
  } }), null, row.updatedAt)
  database.close()
  let codexDatabasePath: string | undefined
  const codexRows = rows.filter((row) => clientOf(row) === "codex")
  if (codexRows.length) {
    codexDatabasePath = join(directory, "state_5.sqlite")
    const codex = new Database(codexDatabasePath)
    codex.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER)")
    codex.exec("CREATE TABLE thread_attachments(id TEXT,thread_id TEXT,attachment_type TEXT,identity_key TEXT,payload TEXT)")
    for (const row of codexRows) {
      codex.query("INSERT INTO threads VALUES (?,?,?,'cli',?,?)").run(row.sessionID, row.directory, row.title, row.lifecycle === "archived" ? 1 : 0, row.updatedAt / 1000)
      codex.query("INSERT INTO thread_attachments VALUES (?,?,?,?,?)").run(row.sessionID, row.sessionID, CODEX_ATTACHMENT_TYPE, "1:fixture", JSON.stringify({
        journalVersion: 1, sessionID: row.sessionID, revision: 1,
        state: { schemaVersion: 1, sessionID: row.sessionID, lifecycle: row.lifecycle, terminal: row.terminal, priority: row.priority, directoryPriority: row.directoryPriority },
      }))
    }
    codex.close()
  }
  const calls = { tree: 0, snapshots: 0, boot: 0, processes: [] as number[], windows: [] as number[] }
  const ports: DesktopPorts = {
    now: () => 9_000_000,
    async readSnapshots() { calls.snapshots++; return snapshots.map((content) => ({ content, modifiedAt: 1 })) },
    async readBootID() { calls.boot++; return "boot" },
    async readProcess(pid) { calls.processes.push(pid); return { startTicks: String(pid), state: "S" } },
    async findKittyWindows(pid) { calls.windows.push(pid); return [pid + 1000] },
    async readTree() {
      calls.tree++
      return { nodes: [{ type: "output", name: "HDMI-1", nodes: [
        { type: "workspace", num: 13, nodes: snapshots.map((snapshot) => ({ window: snapshot.kitty!.pid + 1000, focused: false })) },
      ] }] }
    },
  }
  return { databasePath, ...(codexDatabasePath ? { codexDatabasePath } : {}), ports, calls }
}

test("Mod+p ordering is asking, stopped, working, unknown, then priority, oldest idle and ID", () => {
  const rows = [
    row("unknown", null, 999), row("work", "working", 100),
    row("idle-younger", "stopped", 2, 200), row("idle-older", "stopped", 2, 100),
    row("idle-priority", "stopped", 3, 900), row("ask-z", "asking", 0, 0), row("ask-a", "asking", 0, 9999),
  ]
  expect(rows.sort(compareJumpRows).map((item) => item.sessionID)).toEqual([
    "ask-a", "ask-z", "idle-priority", "idle-older", "idle-younger", "work", "unknown",
  ])
})

test("jump reads native priorities, preserves all lifecycle/terminal states and does not write DB", async () => {
  const archived = { ...row("archived", "asking", 2), lifecycle: "archived" as const, terminal: "closed" as const }
  const stashed = { ...row("stashed", "asking", 1), lifecycle: "stashed" as const }
  const setup = await fixture([archived, stashed], [snapshot("archived", 10, "asking"), snapshot("stashed", 20, "asking")])
  const before = await readFile(setup.databasePath)
  expect(await jumpCandidate(setup)).toEqual({ sessionID: "archived", workspace: 13, monitor: "HDMI-1", x11_window: 1110 })
  expect(await readFile(setup.databasePath)).toEqual(before)
  expect(setup.calls.tree).toBe(1)
  expect(setup.calls.snapshots).toBe(1)
  expect(setup.calls.boot).toBe(1)
  expect(new Set(setup.calls.processes).size).toBe(setup.calls.processes.length)
  expect(new Set(setup.calls.windows).size).toBe(setup.calls.windows.length)
})

test("excludes focused X11 target without marks and finds floating windows under the actual output", async () => {
  const setup = await fixture([row("focused", "asking"), row("floating", "stopped")], [snapshot("focused", 10, "asking"), snapshot("floating", 20)])
  setup.ports.readTree = async () => ({ nodes: [{ type: "output", name: "DP-2", nodes: [
    { type: "workspace", num: 25, nodes: [{ window: 1110, focused: true }], floating_nodes: [{ nodes: [{ window: 1120 }] }] },
  ] }] })
  expect(await jumpCandidate(setup)).toEqual({ sessionID: "floating", workspace: 25, monitor: "DP-2", x11_window: 1120 })
})

test("excludes every TUI of the focused conversation regardless of snapshot order", async () => {
  for (const reverse of [false, true]) {
    const observations = [snapshot("focused", 10, "asking"), snapshot("focused", 20, "asking"), snapshot("other", 30, "stopped")]
    const setup = await fixture([row("focused", "asking", 9), row("other", "stopped")], reverse ? observations.reverse() : observations)
    setup.ports.readTree = async () => ({ nodes: [{ type: "output", name: "DP-1", nodes: [
      { type: "workspace", num: 1, nodes: [{ window: 1110, focused: true }, { window: 1120 }, { window: 1130 }] },
    ] }] })
    expect(await jumpCandidate(setup)).toEqual({ sessionID: "other", workspace: 1, monitor: "DP-1", x11_window: 1130 })
  }
})

test("omits multi-window Kitty even when both windows share a workspace", async () => {
  const setup = await fixture([row("ambiguous", "asking"), row("safe", "stopped")], [snapshot("ambiguous", 10, "asking"), snapshot("safe", 20)])
  setup.ports.findKittyWindows = async (pid) => pid === 110 ? [1110, 1120] : [1120]
  expect((await jumpCandidate(setup))?.sessionID).toBe("safe")
})

test("ignores dead, reused, zombie, prior-boot and missing Kitty identities", async () => {
  for (const failure of ["dead", "reused", "zombie", "boot", "kitty"] as const) {
    const observation = snapshot("stale", 10, "asking")
    const setup = await fixture([row("stale", "asking")], [observation])
    if (failure === "boot") observation.process.bootID = "previous-boot"
    else if (failure === "kitty") observation.kitty = null
    else setup.ports.readProcess = async () => failure === "dead" ? undefined : {
      startTicks: failure === "reused" ? "999" : "10", state: failure === "zombie" ? "Z" : "S",
    }
    expect(await jumpCandidate(setup)).toBeUndefined()
    expect(setup.calls.windows).toHaveLength(0)
  }
})

test("excludes subagents even if their snapshot asks, and untracked roots default to priority zero", async () => {
  const setup = await fixture([row("root", "working")], [snapshot("root", 10, "working"), snapshot("child", 20, "asking")])
  const database = new Database(setup.databasePath)
  database.query("UPDATE session SET metadata = NULL WHERE id = 'root'").run()
  database.query("INSERT INTO session VALUES ('child','root','/project','Child',NULL,NULL,999)").run()
  database.close()
  expect((await jumpCandidate(setup))?.sessionID).toBe("root")
})

test("idle age follows native updatedAt and latest observation controls root activity", async () => {
  const old = snapshot("newer", 30, "asking")
  const newer = snapshot("newer", 10, "stopped")
  newer.observation.observedAt = 2
  const setup = await fixture([row("newer", "stopped", 0, 200), row("older", "stopped", 0, 100)], [old, newer, snapshot("older", 20)])
  expect((await jumpCandidate(setup))?.sessionID).toBe("older")
})

test("scratch, unknown outputs and windows absent from i3 cannot be selected", () => {
  const result = jumpWindows({ nodes: [
    { type: "output", name: "__i3", nodes: [{ type: "workspace", num: -1, nodes: [{ window: 1 }] }] },
    { type: "output", name: "DP-1\";exec bad", nodes: [{ type: "workspace", num: 1, nodes: [{ window: 2 }] }] },
    { type: "output", name: "DP-1", nodes: [{ type: "workspace", num: 10, nodes: [{ window: 3, focused: true }] }] },
  ] })
  expect([...result.locations.entries()]).toEqual([[3, { workspace: 10, monitor: "DP-1" }]])
  expect([...result.focused]).toEqual([3])
})

test("desktop query failures are errors instead of silently falling back to a legacy target", async () => {
  const setup = await fixture([row("root", "stopped")], [snapshot("root", 10)])
  setup.ports.readTree = async () => { throw new Error("i3 unavailable") }
  await expect(jumpCandidate(setup)).rejects.toThrow("i3 unavailable")
})

test("Mod+p compares both clients using native priority and preserves the selected client's identity", async () => {
  const codex = { ...row("codex-root", "asking", 3), client: "codex" as const, lifecycle: "stashed" as const }
  const observation = snapshot(codex.sessionID, 20, "asking")
  observation.observation.client = "codex"
  const setup = await fixture([row("oc-root", "asking", 2), codex], [snapshot("oc-root", 10, "asking"), observation])
  expect(await jumpCandidate(setup)).toEqual({ client: "codex", sessionID: "codex-root", workspace: 13, monitor: "HDMI-1", x11_window: 1120 })
})

test("focusing OpenCode does not exclude Codex with the same native ID", async () => {
  const codex = { ...row("same", "asking"), client: "codex" as const }
  const observation = snapshot("same", 20, "asking")
  observation.observation.client = "codex"
  const setup = await fixture([row("same", "asking"), codex], [snapshot("same", 10, "asking"), observation])
  setup.ports.readTree = async () => ({ nodes: [{ type: "output", name: "DP-1", nodes: [
    { type: "workspace", num: 4, nodes: [{ window: 1110, focused: true }, { window: 1120 }] },
  ] }] })
  expect(await jumpCandidate(setup)).toEqual({ client: "codex", sessionID: "same", workspace: 4, monitor: "DP-1", x11_window: 1120 })
  observation.codexDatabasePath = "/another-home/state_5.sqlite"
  expect(await jumpCandidate(setup)).toBeUndefined()
})

test("Mod+p inherits the directory preference across clients and history without changing activity precedence", async () => {
  const anchor: ListingRow = { ...row("history", null, 50), directory: "/idea", lifecycle: "archived", terminal: "closed",
    directoryPriority: { directory: "/idea", revision: 2, value: 10 } }
  const active: ListingRow = { ...row("codex-new", "stopped", 0, 100), client: "codex", directory: "/idea" }
  const rival: ListingRow = { ...row("rival", "stopped", 8, 1), directory: "/another-idea" }
  const codex = snapshot(active.sessionID, 20, "stopped")
  codex.observation.client = "codex"
  const setup = await fixture([anchor, active, rival], [codex, snapshot("rival", 10, "stopped")])
  expect((await jumpCandidate(setup))?.sessionID).toBe("codex-new")
  const asking = await fixture([anchor, active, rival], [codex, snapshot("rival", 10, "asking")])
  expect((await jumpCandidate(asking))?.sessionID).toBe("rival")
  const lowered = await fixture([{ ...anchor, directoryPriority: { directory: "/idea", revision: 3, value: 0 } }, active, rival],
    [codex, snapshot("rival", 10, "stopped")])
  expect((await jumpCandidate(lowered))?.sessionID).toBe("rival")
})
