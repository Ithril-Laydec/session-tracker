import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, readFile, readdir, rm, stat, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { adjustPriority, cycleLifecycle, moveDirectory, remoteProjectID, resolveDestination, setPriority, setPriorities } from "./actions"
import { listRootSessions, listTrackedSessions } from "./catalog"
import { METADATA_KEY, readState } from "./model"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "tracker-actions-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec(`CREATE TABLE project(id TEXT PRIMARY KEY);
    INSERT INTO project VALUES ('source'),('destination'),('global');
    CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT,
      time_archived INTEGER, time_updated INTEGER, project_id TEXT REFERENCES project(id), path TEXT, workspace_id TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)`)
  const insert = db.query("INSERT INTO session VALUES (?, ?, '/source', 'Title', ?, NULL, 1234, 'source', '', 'old-workspace')")
  const tracked = (id: string, priority = 0, terminal = "open") => ({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: id, lifecycle: "open", terminal, priority, future: "preserved",
  }, other: { setting: true } })
  insert.run("ses_legacy", null, JSON.stringify({ other: true }))
  insert.run("ses_a", null, JSON.stringify(tracked("ses_a")))
  insert.run("ses_b", null, JSON.stringify(tracked("ses_b")))
  insert.run("ses_c", null, JSON.stringify(tracked("ses_c")))
  insert.run("ses_closed", null, JSON.stringify(tracked("ses_closed", 0, "closed")))
  insert.run("ses_fork", null, JSON.stringify(tracked("ses_a", 20)))
  insert.run("ses_child", "ses_a", JSON.stringify(tracked("ses_child")))
  insert.run("ses_bad", null, "not json")
  db.query("INSERT INTO message VALUES ('m', 'ses_a', 100, ?)").run(JSON.stringify({ role: "user", text: "unchanged" }))
  db.close()
  return { directory, path }
}

function metadata(path: string, id: string) {
  const db = new Database(path, { readonly: true })
  try { return JSON.parse(db.query<{ metadata: string }, [string]>("SELECT metadata FROM session WHERE id=?").get(id)!.metadata) }
  finally { db.close() }
}

test("organization cycles open archived stashed open without creating legacy terminal intent", async () => {
  const { path } = await fixture()
  for (const expected of ["archived", "stashed", "open"] as const) {
    expect(cycleLifecycle(path, "ses_legacy")).toBe(expected)
    expect(metadata(path, "ses_legacy")).toEqual({ other: true, [METADATA_KEY]: {
      schemaVersion: 1, sessionID: "ses_legacy", lifecycle: expected,
    } })
    expect(listRootSessions(path).find((row) => row.sessionID === "ses_legacy")).toMatchObject({ lifecycle: expected, terminal: null })
  }
  // A malformed unrelated row cannot make restore silently accept it.
  const db = new Database(path); db.query("DELETE FROM session WHERE id='ses_bad'").run(); db.close()
  expect(listTrackedSessions(path).some((row) => row.sessionID === "ses_legacy")).toBe(false)
  expect(readState({ id: "ses_legacy", directory: "/source", title: "Title", metadata: metadata(path, "ses_legacy") }).terminal).toBe("closed")
})

test("organization preserves terminal state, priority, other metadata and conversation timestamps", async () => {
  const { path } = await fixture()
  setPriority(path, "ses_a", 7)
  cycleLifecycle(path, "ses_a")
  cycleLifecycle(path, "ses_closed")
  expect(metadata(path, "ses_a")).toEqual({ other: { setting: true }, [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_a", lifecycle: "archived", terminal: "open", priority: 7, future: "preserved",
  } })
  expect(metadata(path, "ses_closed")[METADATA_KEY].terminal).toBe("closed")
  const db = new Database(path, { readonly: true })
  expect(db.query("SELECT time_updated,time_archived FROM session WHERE id='ses_a'").get()).toEqual({ time_updated: 1234, time_archived: null })
  expect(db.query("SELECT data FROM message").get()).toEqual({ data: JSON.stringify({ role: "user", text: "unchanged" }) })
  db.close()
})

test("priority batch replay accepts already-committed ranks and rejects conflicts atomically", async () => {
  const { path } = await fixture()
  setPriorities(path, [{ sessionID: "ses_a", expectedPriority: 0, priority: 2 }, { sessionID: "ses_b", expectedPriority: 0, priority: 1 }])
  setPriorities(path, [{ sessionID: "ses_a", expectedPriority: 0, priority: 2 }, { sessionID: "ses_b", expectedPriority: 0, priority: 1 }])
  expect(metadata(path, "ses_a")[METADATA_KEY]).toMatchObject({ priority: 2, terminal: "open", future: "preserved" })
  setPriority(path, "ses_b", 8)
  expect(() => setPriorities(path, [{ sessionID: "ses_a", expectedPriority: 2, priority: 1 }, { sessionID: "ses_b", expectedPriority: 1, priority: 2 }])).toThrow("fuera de st")
  expect(metadata(path, "ses_a")[METADATA_KEY].priority).toBe(2)
  expect(metadata(path, "ses_b")[METADATA_KEY].priority).toBe(8)
})

test("directory priority writes an explicit zero, replays idempotently and preserves native metadata", async () => {
  const { path } = await fixture()
  cycleLifecycle(path, "ses_a")
  const directoryPriority = { directory: "/source", revision: 1, value: 0 }
  const updates = [{ sessionID: "ses_a", priority: 0, expectedPriority: 0, directoryPriority, expectedDirectoryPriority: null }]
  setPriorities(path, updates)
  setPriorities(path, updates)
  expect(metadata(path, "ses_a")).toEqual({ other: { setting: true }, [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_a", lifecycle: "archived", terminal: "open", priority: 0,
    future: "preserved", directoryPriority,
  } })
  expect(listRootSessions(path).find((row) => row.sessionID === "ses_a")!.directoryPriority).toEqual(directoryPriority)
  const db = new Database(path, { readonly: true })
  try { expect(db.query("SELECT time_updated,time_archived FROM session WHERE id='ses_a'").get()).toEqual({ time_updated: 1234, time_archived: null }) }
  finally { db.close() }
})

test("directory preference CAS rejects a newer revision even when its value is unchanged, atomically", async () => {
  const { path } = await fixture()
  const old = { directory: "/source", revision: 1, value: 5 }
  setPriorities(path, [{ sessionID: "ses_a", priority: 5, directoryPriority: old, expectedDirectoryPriority: null }])
  const latest = { ...old, revision: 2 }
  setPriorities(path, [{ sessionID: "ses_a", priority: 5, directoryPriority: latest, expectedDirectoryPriority: old }])
  expect(() => setPriorities(path, [
    { sessionID: "ses_b", priority: 8, expectedPriority: 0 },
    { sessionID: "ses_a", priority: 5, expectedPriority: 0, directoryPriority: old, expectedDirectoryPriority: null },
  ])).toThrow("fuera de st")
  expect(metadata(path, "ses_b")[METADATA_KEY].priority).toBe(0)
  expect(metadata(path, "ses_a")[METADATA_KEY].directoryPriority).toEqual(latest)
  const lowered = { ...latest, revision: 3, value: 0 }
  setPriorities(path, [{ sessionID: "ses_a", priority: 0, expectedPriority: 5, directoryPriority: lowered, expectedDirectoryPriority: latest }])
  expect(metadata(path, "ses_a")[METADATA_KEY]).toMatchObject({ priority: 0, directoryPriority: lowered })
})

test("directory batch refuses invalid stamps, inconsistent target values and malformed expected stamps", async () => {
  const { path } = await fixture()
  const before = metadata(path, "ses_a")
  const valid = { directory: "/source", revision: 1, value: 0 }
  for (const directoryPriority of [{ ...valid, revision: 0 }, { ...valid, directory: "relative" }, { ...valid, value: 1 }]) {
    expect(() => setPriorities(path, [{ sessionID: "ses_a", priority: 0, directoryPriority }])).toThrow("inválida")
  }
  expect(() => setPriorities(path, [{ sessionID: "ses_a", priority: 0, directoryPriority: valid,
    expectedDirectoryPriority: { ...valid, revision: 0 } }])).toThrow("inválida")
  expect(metadata(path, "ses_a")).toEqual(before)
})

test("fork mutations discard inherited terminal, priority and private namespace fields", async () => {
  const { path } = await fixture()
  cycleLifecycle(path, "ses_fork")
  expect(metadata(path, "ses_fork")[METADATA_KEY]).toEqual({ schemaVersion: 1, sessionID: "ses_fork", lifecycle: "archived" })
})

test("mutations reject missing children malformed or future rows without rewriting metadata", async () => {
  const { path } = await fixture()
  const before = await readFile(path)
  for (const id of ["ses_missing", "ses_child", "ses_bad"]) expect(() => cycleLifecycle(path, id)).toThrow()
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity]) expect(() => setPriority(path, "ses_a", value)).toThrow()
  expect(await readFile(path)).toEqual(before)
})

test("priority changes adjust only the selected conversation and leave ties untouched", async () => {
  const { path } = await fixture()
  const initial = ["ses_a", "ses_b", "ses_c"].map((sessionID) => ({ sessionID, priority: 0 }))
  adjustPriority(path, "ses_c", "up", initial)
  expect(initial.map((row) => metadata(path, row.sessionID)[METADATA_KEY].priority)).toEqual([0, 0, 1])
  adjustPriority(path, "ses_a", "up", [{ sessionID: "ses_a", priority: 0 }, { sessionID: "ses_c", priority: 1 }, { sessionID: "ses_b", priority: 0 }])
  expect(initial.map((row) => metadata(path, row.sessionID)[METADATA_KEY].priority)).toEqual([1, 0, 1])
  expect(metadata(path, "ses_a")[METADATA_KEY].terminal).toBe("open")
})

test("priority changes can stop in a gap without rewriting another conversation", async () => {
  const { path } = await fixture()
  setPriority(path, "ses_a", 9)
  setPriority(path, "ses_b", 5)
  const unchanged = metadata(path, "ses_a")
  for (let priority = 5; priority < 7; priority++) {
    adjustPriority(path, "ses_b", "up", [{ sessionID: "ses_a", priority: 9 }, { sessionID: "ses_b", priority }])
    expect(metadata(path, "ses_b")[METADATA_KEY].priority).toBe(priority + 1)
  }
  expect(metadata(path, "ses_a")).toEqual(unchanged)
  adjustPriority(path, "ses_b", "down", [{ sessionID: "ses_a", priority: 9 }, { sessionID: "ses_b", priority: 7 }])
  expect(metadata(path, "ses_b")[METADATA_KEY].priority).toBe(6)
  expect(metadata(path, "ses_a")).toEqual(unchanged)
})

test("priority stale list, inactive rows and duplicates fail atomically", async () => {
  const { path } = await fixture()
  setPriority(path, "ses_b", 7)
  const before = await readFile(path)
  expect(() => adjustPriority(path, "ses_a", "down", [{ sessionID: "ses_a", priority: 0 }, { sessionID: "ses_b", priority: 0 }])).toThrow("cambió")
  expect(() => adjustPriority(path, "ses_a", "down", [{ sessionID: "ses_a", priority: 0 }, { sessionID: "ses_closed", priority: 0 }])).toThrow("cambió")
  expect(() => adjustPriority(path, "ses_a", "down", [{ sessionID: "ses_a", priority: 0 }, { sessionID: "ses_a", priority: 0 }])).toThrow("inválida")
  expect(await readFile(path)).toEqual(before)
})

test("a single conversation can increase past list size and decrease while preserving native metadata", async () => {
  const { path } = await fixture()
  for (let priority = 0; priority < 10; priority++) {
    adjustPriority(path, "ses_a", "up", [{ sessionID: "ses_a", priority }])
    expect(metadata(path, "ses_a")[METADATA_KEY].priority).toBe(priority + 1)
  }
  expect(metadata(path, "ses_a")).toMatchObject({
    [METADATA_KEY]: { priority: 10, terminal: "open", lifecycle: "open", future: "preserved" }, other: { setting: true },
  })
  adjustPriority(path, "ses_a", "down", [{ sessionID: "ses_a", priority: 10 }])
  expect(metadata(path, "ses_a")[METADATA_KEY].priority).toBe(9)
  expect(metadata(path, "ses_b")[METADATA_KEY].priority).toBe(0)
})

test("directory move updates native project/path, clears workspace and saves private original metadata", async () => {
  const { path, directory } = await fixture()
  moveDirectory(path, "ses_a", "/destination/sub", {
    resolveDestination: () => ({ directory: "/destination/sub", projectID: "destination", path: "sub" }), now: () => 5000,
  })
  const db = new Database(path, { readonly: true })
  expect(db.query("SELECT project_id,directory,path,workspace_id,time_updated FROM session WHERE id='ses_a'").get()).toEqual({
    project_id: "destination", directory: "/destination/sub", path: "sub", workspace_id: null, time_updated: 5000,
  })
  expect(db.query("SELECT count(*) AS count FROM message WHERE session_id='ses_a'").get()).toEqual({ count: 1 })
  db.close()
  const backups = await readdir(join(directory, "session-move-backups"))
  expect(backups).toHaveLength(1)
  const backup = join(directory, "session-move-backups", backups[0]!)
  expect((await stat(backup)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(backup, "utf8")).session).toMatchObject({ id: "ses_a", project_id: "source", directory: "/source", workspace_id: "old-workspace" })
  expect(metadata(path, "ses_a")[METADATA_KEY].terminal).toBe("open")
})

test("unknown destination project and missing database cannot create or mutate sessions", async () => {
  const { path, directory } = await fixture()
  const before = await readFile(path)
  expect(() => moveDirectory(path, "ses_a", "/destination", { resolveDestination: () => ({ directory: "/destination", projectID: "unknown", path: "" }) })).toThrow("no registrado")
  expect(await readFile(path)).toEqual(before)
  expect(() => cycleLifecycle(join(directory, "missing.db"), "ses_a")).toThrow()
  expect(await readdir(directory)).toEqual(["opencode.db"])
})

test("native destination resolution preserves remote normalization and global directory paths", async () => {
  const { directory } = await fixture()
  const destination = join(directory, "folder with spaces")
  await mkdir(destination)
  expect(resolveDestination(destination)).toEqual({ directory: destination, projectID: "global", path: destination.slice(1) })
  expect(remoteProjectID("https://EXAMPLE.com/org/repo.git/")).toBe(remoteProjectID("git@example.com:org/repo.git"))
  expect(remoteProjectID("file:///tmp/repo")).toBeUndefined()
  expect(() => resolveDestination("relative")).toThrow("absoluto")
})

test("destination resolver uses native Git remote identity and falls back to the common-directory cache", async () => {
  const { directory } = await fixture()
  const repo = join(directory, "repo")
  const destination = join(repo, "nested", "project")
  await mkdir(destination, { recursive: true })
  const run = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" })
    expect(result.status).toBe(0)
  }
  run("init", "--quiet")
  run("remote", "add", "origin", "git@EXAMPLE.com:org/repository.git")
  expect(resolveDestination(destination)).toEqual({ directory: destination, projectID: remoteProjectID("https://example.com/org/repository")!, path: "nested/project" })
  run("remote", "remove", "origin")
  await writeFile(join(repo, ".git", "opencode"), "cached-native-project\n")
  expect(resolveDestination(destination)).toEqual({ directory: destination, projectID: "cached-native-project", path: "nested/project" })
})
