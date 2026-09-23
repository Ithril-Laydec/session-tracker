import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listRootSessions, listTrackedSessions, readLastActivities } from "./catalog"
import { METADATA_KEY, type SessionSource, type SourceSession } from "./model"
import { createTracker } from "./tracker"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

test("durable API mutations survive restart and offline read-only recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-db-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const database = new Database(path)
  database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  database.query("INSERT INTO session VALUES (?,NULL,?,?,?,NULL,1234)").run("ses_root", "/project", "Root", JSON.stringify({ other: true }))
  const source: SessionSource = {
    async get(id) {
      const row = database.query<{ id: string; directory: string; title: string; metadata: string }, [string]>("SELECT * FROM session WHERE id = ?").get(id)!
      return { ...row, metadata: JSON.parse(row.metadata) } as SourceSession
    },
    async updateMetadata(id, metadata) { database.query("UPDATE session SET metadata=? WHERE id=?").run(JSON.stringify(metadata), id) },
    async live() { return { statuses: {}, permissions: [], questions: [] } },
  }
  await createTracker(source).open("ses_root")
  const before = await readFile(path)
  expect(listTrackedSessions(path)).toEqual([{ schemaVersion: 1, sessionID: "ses_root", lifecycle: "open", terminal: "open", title: "Root", directory: "/project", updatedAt: 1234 }])
  expect(await readFile(path)).toEqual(before)
  await createTracker(source).close("ses_root")
  database.close()
  expect(listTrackedSessions(path)[0].terminal).toBe("closed")
  const output = await Bun.$`bun ${join(import.meta.dir, "../bin/list.ts")} --db ${path} --restore`.quiet()
  expect(JSON.parse(output.text())).toEqual([])
})

test("offline catalog ignores untracked, child and inherited fork rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-catalog-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const database = new Database(path)
  database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const metadata = JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_root", lifecycle: "open", terminal: "open" } })
  const insert = database.query("INSERT INTO session VALUES (?,?, '/project', 'Title', ?, NULL, 1234)")
  insert.run("ses_root", null, metadata)
  insert.run("ses_fork", null, metadata)
  insert.run("ses_child", "ses_root", metadata)
  insert.run("ses_untracked", null, "{}")
  database.close()
  expect(listTrackedSessions(path).map((row) => row.sessionID)).toEqual(["ses_root"])
})

test("native catalog includes untracked roots and forks without inventing terminal intent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-roots-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const database = new Database(path)
  database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const metadata = JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_tracked", lifecycle: "stashed", terminal: "open" } })
  const insert = database.query("INSERT INTO session VALUES (?, ?, '/project', 'Title', ?, ?, 1234)")
  insert.run("ses_tracked", null, metadata, 1000)
  insert.run("ses_fork", null, metadata, null)
  insert.run("ses_null", null, null, null)
  insert.run("ses_empty", null, "{}", 1000)
  insert.run("ses_other", null, JSON.stringify({ unrelated: true }), null)
  insert.run("ses_child", "ses_tracked", metadata, null)
  database.close()
  const before = await readFile(path)
  const rows = listRootSessions(path)
  expect(rows.map((row) => row.sessionID)).toEqual(["ses_empty", "ses_fork", "ses_null", "ses_other", "ses_tracked"])
  expect(rows.find((row) => row.sessionID === "ses_tracked")).toMatchObject({ lifecycle: "stashed", terminal: "open", schemaVersion: 1, degraded: false })
  expect(rows.find((row) => row.sessionID === "ses_empty")).toMatchObject({ lifecycle: "archived", terminal: null, schemaVersion: null, degraded: false })
  for (const id of ["ses_fork", "ses_null", "ses_other"]) {
    expect(rows.find((row) => row.sessionID === id)).toMatchObject({ lifecycle: "open", terminal: null, schemaVersion: null, degraded: false })
  }
  expect(listTrackedSessions(path).map((row) => row.sessionID)).toEqual(["ses_tracked"])
  expect(await readFile(path)).toEqual(before)
})

test("native catalog isolates malformed and future metadata while offline recovery remains strict", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-invalid-roots-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const database = new Database(path)
  database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const insert = database.query("INSERT INTO session VALUES (?, NULL, '/project', 'Title', ?, 1000, 1234)")
  insert.run("ses_future", JSON.stringify({ [METADATA_KEY]: { schemaVersion: 2, sessionID: "ses_future", lifecycle: "stashed", terminal: "open" } }))
  insert.run("ses_invalid", JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_invalid", lifecycle: "open", terminal: "invalid" } }))
  insert.run("ses_json", "invalid json")
  insert.run("ses_array", "[]")
  insert.run("ses_ok", "{}")
  database.close()
  const before = await readFile(path)
  const rows = listRootSessions(path)
  expect(rows).toHaveLength(5)
  for (const id of ["ses_future", "ses_invalid", "ses_json", "ses_array"]) {
    expect(rows.find((row) => row.sessionID === id)).toMatchObject({ lifecycle: "archived", terminal: null, schemaVersion: null, degraded: true })
  }
  expect(rows.find((row) => row.sessionID === "ses_ok")).toMatchObject({ degraded: false })
  expect(() => listTrackedSessions(path)).toThrow("Unsupported or invalid tracker metadata")
  expect(await readFile(path)).toEqual(before)
})

test("visible root activity uses conversation timestamps and ignores children, metadata edits and invalid dates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-activity-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE INDEX message_session_idx ON message(session_id);
    CREATE TABLE part(id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);
    CREATE INDEX part_session_idx ON part(session_id);
    INSERT INTO session VALUES ('ses_a',NULL,'/','A',NULL,NULL,999999),('ses_empty',NULL,'/','Empty',NULL,NULL,999999),
      ('ses_child','ses_a','/','Child',NULL,NULL,999999)`)
  const message = db.query("INSERT INTO message VALUES (?,?,?,?)")
  const part = db.query("INSERT INTO part VALUES (?,?,?,?)")
  message.run("user", "ses_a", 100, JSON.stringify({ role: "user", time: { completed: 9000 } }))
  message.run("assistant", "ses_a", 200, JSON.stringify({ role: "assistant", time: { completed: 300 } }))
  message.run("other", "ses_a", 9000, JSON.stringify({ role: "system" }))
  message.run("child", "ses_child", 8000, JSON.stringify({ role: "assistant" }))
  message.run("broken", "ses_a", 9000, "not json")
  for (const [id, messageID, data] of [
    ["reasoning", "assistant", { type: "reasoning", time: { start: 350, end: 400 } }],
    ["text", "assistant", { type: "text", time: { start: 410, end: 450 } }],
    ["tool", "assistant", { type: "tool", state: { status: "completed", time: { start: 460, end: 500 } } }],
    ["running", "assistant", { type: "tool", state: { status: "running", time: { start: 550, end: 9000 } } }],
    ["pending", "assistant", { type: "tool", state: { status: "pending", time: { start: 9000, end: 9000 } } }],
    ["userpart", "user", { type: "text", time: { end: 9000 } }],
    ["stringdate", "assistant", { type: "text", time: { start: "9000", end: 8640000000000001 } }],
    ["fractiondate", "assistant", { type: "text", time: { start: -1, end: 600.5 } }],
  ] as const) part.run(id, "ses_a", messageID, JSON.stringify(data))
  part.run("wrong-session", "ses_child", "assistant", JSON.stringify({ type: "text", time: { end: 10000 } }))
  part.run("malformed", "ses_a", "assistant", "not json")
  const before = await readFile(path)
  expect(readLastActivities(path, ["ses_a", "ses_empty", "ses_child", "ses_missing"])).toEqual({
    ses_a: 550, ses_empty: null, ses_child: null, ses_missing: null,
  })
  expect(listRootSessions(path).every((row) => row.lastActivityAt === null)).toBe(true)
  expect(await readFile(path)).toEqual(before)
  db.query("UPDATE part SET data=? WHERE id='tool'").run(JSON.stringify({ type: "tool", state: { status: "error", time: { start: 560, end: 600 } } }))
  expect(readLastActivities(path, ["ses_a"])).toEqual({ ses_a: 600 })
  db.query("DELETE FROM part WHERE session_id='ses_a'").run()
  expect(readLastActivities(path, ["ses_a"])).toEqual({ ses_a: 300 })
  db.close()
})

test("activity query tolerates missing optional message/part tables and empty input never opens a database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-activity-schema-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT); INSERT INTO session VALUES ('ses_a', NULL)")
  expect(readLastActivities(path, ["ses_a"])).toEqual({ ses_a: null })
  db.exec("CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)")
  db.query("INSERT INTO message VALUES ('m','ses_a',50,?)").run(JSON.stringify({ role: "user" }))
  expect(readLastActivities(path, ["ses_a"])).toEqual({ ses_a: 50 })
  db.close()
  expect(readLastActivities(join(directory, "missing.db"), [])).toEqual({})
})

test("catalog exposes valid priorities and unknown terminal state without inheriting either from forks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-priority-catalog-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const insert = db.query("INSERT INTO session VALUES (?,NULL,'/','Title',?,NULL,1234)")
  insert.run("ses_partial", JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_partial", lifecycle: "stashed", priority: 7 } }))
  insert.run("ses_fork", JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_partial", lifecycle: "stashed", priority: 7 } }))
  insert.run("ses_invalid", JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_invalid", lifecycle: "open", terminal: "open", priority: -1 } }))
  db.close()
  const rows = listRootSessions(path)
  expect(rows.find((row) => row.sessionID === "ses_partial")).toMatchObject({ lifecycle: "stashed", priority: 7, terminal: null, degraded: false })
  expect(rows.find((row) => row.sessionID === "ses_fork")).toMatchObject({ lifecycle: "open", priority: 0, terminal: null, degraded: false })
  expect(rows.find((row) => row.sessionID === "ses_invalid")).toMatchObject({ lifecycle: "open", priority: 0, terminal: null, degraded: true })
})
