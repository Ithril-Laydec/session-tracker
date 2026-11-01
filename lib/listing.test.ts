import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { filterListing, loadListing, sortListing, type ListingRow } from "./listing"
import { METADATA_KEY } from "./model"
import type { DesktopPorts, DesktopSnapshot } from "./desktop"

const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

test("directory opt-out hides automation history including missing descendants and symlink aliases, without losing recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "tracker-ignore-")); temporary.push(root)
  const automation = join(root, "automation")
  await mkdir(automation)
  await writeFile(join(automation, ".st-ignore"), "")
  await symlink(automation, join(root, "alias"))
  const template = (await loadListing({ databasePath: await fixture() }))[0]!
  const rows: ListingRow[] = [
    { ...template, sessionID: "automation", client: "codex", directory: join(automation, "old", "batch") },
    { ...template, sessionID: "alias", directory: join(root, "alias", "old") },
    { ...template, sessionID: "normal", directory: join(root, "automation-other") },
  ]
  expect(filterListing(rows, { all: true }).map(row => row.sessionID)).toEqual(["normal"])
  expect(filterListing(rows, { restore: true })).toHaveLength(3)
  await rm(join(automation, ".st-ignore"))
  expect(filterListing(rows, { all: true })).toHaveLength(3)
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-listing-")); temporary.push(directory)
  const databasePath = join(directory, "opencode.db")
  const database = new Database(databasePath)
  database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const insert = database.query("INSERT INTO session VALUES (?,?,?,?,?,NULL,?)")
  for (const [sessionID, lifecycle, terminal, updatedAt, title, path] of [
    ["ses_open", "open", "open", 2000, "Conexión principal", "/project"],
    ["ses_closed", "open", "closed", 1000, "Closed", "/project/child"],
    ["ses_stashed", "stashed", "open", 3000, "Stashed", "/projects-other"],
    ["ses_archived", "archived", "closed", 4000, "Archived", "/other"],
  ] as const) {
    insert.run(sessionID, null, path, title, JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID, lifecycle, terminal } }), updatedAt)
  }
  insert.run("ses_child", "ses_open", "/project", "Child", JSON.stringify({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_child", lifecycle: "open", terminal: "open",
  } }), 5000)
  database.close()
  return databasePath
}

function snapshot(sessionID = "ses_open", pid = 101): DesktopSnapshot {
  return {
    schemaVersion: 1, instanceID: `instance_${pid}`,
    process: { pid, startTicks: String(pid), bootID: "boot" },
    kitty: { pid: pid + 100, startTicks: String(pid + 100), bootID: "boot" },
    observation: { sessionID, directory: "/stale-title", title: "Runtime title", lifecycle: "open", terminal: "open", activity: "working", observedAt: 1 },
  }
}

function desktop(snapshots: unknown[]) {
  const calls = { tree: 0, windows: [] as number[], process: [] as number[] }
  const ports: DesktopPorts = {
    now: () => 9_999_999,
    readSnapshots: async () => snapshots.map((content) => ({ content, modifiedAt: 1 })),
    readBootID: async () => "boot",
    async readProcess(pid) { calls.process.push(pid); return { startTicks: String(pid), state: "S" } },
    async readTree() {
      calls.tree++
      return { nodes: [
        { type: "workspace", num: 102, nodes: [{ window: 1001 }], floating_nodes: [] },
        { type: "workspace", num: 4, nodes: [], floating_nodes: [{ nodes: [{ window: 1002 }] }] },
      ] }
    },
    async findKittyWindows(pid) { calls.windows.push(pid); return pid === 201 ? [1001] : [1002] },
  }
  return { ports, calls }
}

test("listing reads durable states and latest live root activity without database writes or age expiry", async () => {
  const databasePath = await fixture()
  const before = await readFile(databasePath)
  const root = snapshot()
  const stashed = snapshot("ses_stashed", 102)
  const { ports, calls } = desktop([root, stashed, snapshot("ses_child", 103)])
  const rows = await loadListing({ databasePath, ports })
  expect(rows.map((row) => row.sessionID)).toEqual(["ses_open", "ses_closed", "ses_archived", "ses_stashed"])
  expect(rows[0]).toMatchObject({ activity: "working", activityObservedAt: 1, slot: 2, slots: [2], live: true, title: "Conexión principal", directory: "/project", updatedAt: 2000 })
  expect(rows[3]).toMatchObject({ activity: "working", slot: 4, lifecycle: "stashed", terminal: "open" })
  expect(rows[1]).toMatchObject({ activity: null, activityObservedAt: null, slot: null, live: false, terminal: "closed" })
  expect(calls.tree).toBe(1)
  expect(calls.process.includes(103)).toBe(false)
  expect(await readFile(databasePath)).toEqual(before)
})

test("combined catalog joins activity by client and native ID, excluding foreign Codex databases and subagents", async () => {
  const databasePath = await fixture()
  const codexDatabasePath = join(databasePath, "..", "state_5.sqlite")
  const db = new Database(codexDatabasePath)
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER)")
  db.query("INSERT INTO threads VALUES(?,?,?,?,0,3)").run("ses_open", "/project", "Codex conversation", "cli")
  db.query("INSERT INTO threads VALUES(?,?,?,?,0,4)").run("child", "/project", "Codex subagent", JSON.stringify({ subagent: { thread_spawn: {} } }))
  db.close()
  const before = await readFile(codexDatabasePath)
  const codex = snapshot("ses_open", 102)
  codex.observation.client = "codex"
  codex.observation.activity = "asking"
  codex.codexDatabasePath = codexDatabasePath
  const foreign = snapshot("ses_open", 103)
  foreign.observation = { ...foreign.observation, client: "codex", activity: "stopped", observedAt: 100 }
  foreign.codexDatabasePath = "/other/state_5.sqlite"
  const { ports } = desktop([snapshot(), codex, foreign])
  const rows = await loadListing({ databasePath, codexDatabasePath, ports })
  expect(rows).toHaveLength(5)
  expect(rows.find((row) => row.client === "codex")).toMatchObject({ sessionID: "ses_open", title: "Codex conversation", activity: "asking", slot: 4, terminal: null })
  expect(rows.find((row) => row.client === "opencode" && row.sessionID === "ses_open")).toMatchObject({ activity: "working", slot: 2 })
  expect(filterListing(rows, { search: "codex" })).toHaveLength(1)
  expect(await readFile(codexDatabasePath)).toEqual(before)
})

test("an absent or incompatible secondary catalog does not hide OpenCode history", async () => {
  const databasePath = await fixture()
  const codexDatabasePath = join(databasePath, "..", "invalid-codex.sqlite")
  const missing = await loadListing({ databasePath, codexDatabasePath })
  expect(missing).toHaveLength(4)
  const db = new Database(codexDatabasePath); db.exec("CREATE TABLE unrelated(value TEXT)"); db.close()
  const errors: string[] = []
  const rows = await loadListing({ databasePath, codexDatabasePath, onSourceError: (client) => { errors.push(client) } })
  expect(rows).toHaveLength(4)
  expect(errors).toEqual(["codex"])
})

test("listing includes native roots before registration and restores only their own recorded open terminals", async () => {
  const databasePath = await fixture()
  const database = new Database(databasePath)
  const insert = database.query("INSERT INTO session VALUES (?, NULL, '/project', ?, ?, NULL, 6000)")
  insert.run("ses_untracked", "Untracked", null)
  insert.run("ses_empty", "Empty", "{}")
  insert.run("ses_fork", "Fork", JSON.stringify({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_open", lifecycle: "open", terminal: "open",
  } }))
  insert.run("ses_future", "Future", JSON.stringify({ [METADATA_KEY]: {
    schemaVersion: 2, sessionID: "ses_future", lifecycle: "open", terminal: "open",
  } }))
  database.close()
  const before = await readFile(databasePath)
  const { ports } = desktop([snapshot("ses_future")])
  const rows = await loadListing({ databasePath, ports })
  expect(rows).toHaveLength(8)
  for (const id of ["ses_untracked", "ses_empty", "ses_fork", "ses_future"]) {
    expect(rows.find((row) => row.sessionID === id)).toMatchObject({ terminal: null, schemaVersion: null })
  }
  expect(rows.find((row) => row.sessionID === "ses_future")).toMatchObject({ activity: "working", live: true, degraded: true })
  expect(filterListing(rows, { restore: true }).map((row) => row.sessionID)).toEqual(["ses_open", "ses_stashed"])
  expect(filterListing(rows, { cwd: "/project" })).toHaveLength(6)
  expect(await readFile(databasePath)).toEqual(before)
})

test("dead, reused, zombie and previous-boot snapshots do not query X or erase restoration intent", async () => {
  const databasePath = await fixture()
  const missing = snapshot("ses_open", 101)
  const reused = snapshot("ses_open", 102)
  const zombie = snapshot("ses_open", 103)
  const previousBoot = snapshot("ses_open", 104)
  previousBoot.process.bootID = "old-boot"
  const { ports, calls } = desktop([missing, reused, zombie, previousBoot, { schemaVersion: 99 }])
  ports.readProcess = async (pid) => pid === 101 ? undefined
    : { startTicks: pid === 102 ? "different-start" : String(pid), state: "Z" }
  const rows = await loadListing({ databasePath, ports })
  expect(rows[0]).toMatchObject({ activity: null, slot: null, live: false, terminal: "open" })
  expect(calls.tree).toBe(0)
  expect(calls.windows).toEqual([])
  expect(filterListing(rows, { restore: true }).map((row) => row.sessionID)).toEqual(["ses_open", "ses_stashed"])
})

test("latest observation overrides older activity and equal-time disagreement becomes unknown", async () => {
  const databasePath = await fixture()
  const old = snapshot()
  const latest = snapshot("ses_open", 102)
  latest.observation.observedAt = 2
  latest.observation.activity = null
  latest.observation.error = "Unavailable"
  const { ports } = desktop([old, latest])
  const rows = await loadListing({ databasePath, ports })
  expect(rows[0]).toMatchObject({ activity: null, degraded: true, slots: [2, 4], slot: null, live: true })
  latest.observation.activity = "asking"
  latest.observation.observedAt = 1
  expect((await loadListing({ databasePath, ports }))[0]).toMatchObject({ activity: null, degraded: true })
  latest.observation.observedAt = 2
  delete latest.observation.error
  expect((await loadListing({ databasePath, ports }))[0]).toMatchObject({ activity: "asking", degraded: false })
})

test("live activity survives missing Kitty and desktop query failures", async () => {
  const databasePath = await fixture()
  const root = snapshot()
  const { ports, calls } = desktop([root])
  root.kitty = null
  expect((await loadListing({ databasePath, ports }))[0]).toMatchObject({ activity: "working", live: true, slot: null })
  expect(calls.tree).toBe(0)
  root.kitty = snapshot().kitty
  ports.readTree = async () => { throw new Error("i3 unavailable") }
  expect((await loadListing({ databasePath, ports }))[0]).toMatchObject({ activity: "working", live: true, slot: null, degraded: true })
  ports.readSnapshots = async () => { throw new Error("runtime unavailable") }
  expect((await loadListing({ databasePath, ports }))[0]).toMatchObject({ activity: null, live: false, slot: null, terminal: "open", degraded: true })
})

test("one Kitty mapped to multiple distinct slots stays unlocated, and xdotool failure degrades only its row", async () => {
  const databasePath = await fixture()
  const { ports } = desktop([snapshot(), snapshot("ses_stashed", 102)])
  ports.findKittyWindows = async (pid) => {
    if (pid === 201) return [1001, 1002]
    throw new Error("xdotool unavailable")
  }
  const rows = await loadListing({ databasePath, ports })
  expect(rows[0]).toMatchObject({ activity: "working", slots: [], slot: null })
  expect(rows[3]).toMatchObject({ activity: "working", slots: [], slot: null, degraded: true })
})

test("filters respect cwd path boundaries, explicit projects, accented search and durable state", async () => {
  const rows = await loadListing({ databasePath: await fixture() })
  const ids = (items: ListingRow[]) => items.map((row) => row.sessionID)
  expect(ids(filterListing(rows, { cwd: "/project/" }))).toEqual(["ses_open", "ses_closed"])
  expect(ids(filterListing(rows, { cwd: "/project", all: true }))).toHaveLength(4)
  expect(ids(filterListing(rows, { cwd: "/other", all: true, project: "/project" }))).toEqual(["ses_open", "ses_closed"])
  expect(ids(filterListing(rows, { search: " CONEXION " }))).toEqual(["ses_open"])
  expect(ids(filterListing(rows, { search: " project   PRINCIPAL\tconexion " }))).toEqual(["ses_open"])
  expect(ids(filterListing(rows, { search: "conexion missing" }))).toEqual([])
  expect(ids(filterListing(rows, { search: "SES_CLOSED" }))).toEqual(["ses_closed"])
  expect(ids(filterListing(rows, { search: "projects-other" }))).toEqual(["ses_stashed"])
  expect(ids(filterListing(rows, { lifecycle: "archived", restore: true }))).toEqual([])
  expect(ids(filterListing(rows, { cwd: "/" }))).toHaveLength(4)
})

test("sort uses lifecycle then recency with stable session ID ties without mutating input", async () => {
  const rows = await loadListing({ databasePath: await fixture() })
  rows.reverse()
  const before = rows.map((row) => row.sessionID)
  expect(sortListing(rows).map((row) => row.sessionID)).toEqual(["ses_open", "ses_closed", "ses_archived", "ses_stashed"])
  expect(rows.map((row) => row.sessionID)).toEqual(before)
})

test("only st presentation hides confirmed empty Codex sessions and restore retains terminal intent", async () => {
  const template = (await loadListing({ databasePath: await fixture() }))[0]!
  const rows: ListingRow[] = [
    { ...template, sessionID: "empty-codex", client: "codex", empty: true, terminal: "open" },
    { ...template, sessionID: "empty-closed", client: "codex", empty: true, terminal: "closed" },
    { ...template, sessionID: "unknown-codex", client: "codex" },
    { ...template, sessionID: "started-codex", client: "codex", empty: false },
    { ...template, sessionID: "opencode", client: "opencode", empty: true },
  ]
  expect(filterListing(rows, { all: true }).map((row) => row.sessionID))
    .toEqual(["unknown-codex", "started-codex", "opencode"])
  expect(filterListing(rows, { restore: true }).map((row) => row.sessionID))
    .toEqual(["empty-codex", "unknown-codex", "started-codex", "opencode"])
  expect(rows).toHaveLength(5)
})

test("current and project scopes include deeply nested directories through recorded symlink aliases", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-scope-")); temporary.push(directory)
  const project = join(directory, "real", "project"), alias = join(directory, "alias")
  await mkdir(join(project, "one", "two"), { recursive: true })
  await symlink(project, alias)
  const template = (await loadListing({ databasePath: await fixture() }))[0]!
  const rows = [
    { ...template, sessionID: "direct", directory: project },
    { ...template, sessionID: "deep", directory: join(project, "one", "two") },
    { ...template, sessionID: "alias", directory: join(alias, "one", "two") },
    { ...template, sessionID: "removed", directory: join(alias, "removed", "child") },
    { ...template, sessionID: "neighbor", directory: project + "-other" },
  ]
  const ids = (scope: { cwd?: string; project?: string; all?: boolean }) => filterListing(rows, scope).map((row) => row.sessionID)
  expect(ids({ cwd: project })).toEqual(["direct", "deep", "alias", "removed"])
  expect(ids({ cwd: alias })).toEqual(["direct", "deep", "alias", "removed"])
  expect(ids({ cwd: directory, project: alias })).toEqual(["direct", "deep", "alias", "removed"])
  expect(ids({ cwd: project, all: true })).toHaveLength(5)
})

test("process watches use validated identities and clear when no live roots remain", async () => {
  const databasePath = await fixture()
  const root = snapshot()
  const files = [root]
  const { ports } = desktop(files)
  const watches: number[][] = []
  ports.watchProcesses = (identities) => { watches.push(identities.map((identity) => identity.pid).sort()) }
  await loadListing({ databasePath, ports })
  expect(watches).toEqual([[101, 201]])
  ports.readProcess = async () => undefined
  await loadListing({ databasePath, ports })
  expect(watches[1]).toEqual([])
  files.splice(0)
  await loadListing({ databasePath, ports })
  expect(watches[2]).toEqual([])
  files.push(root)
  ports.readProcess = async (pid) => ({ startTicks: String(pid), state: "S" })
  ports.watchProcesses = () => { throw new Error("Process watch unavailable") }
  expect((await loadListing({ databasePath, ports }))[0]).toMatchObject({ terminal: "open", activity: null, degraded: true })
})
