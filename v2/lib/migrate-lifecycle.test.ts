import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateLifecycle } from "./migrate-lifecycle"
import { METADATA_KEY } from "./model"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tracker-lifecycle-migration-"))
  directories.push(directory)
  const databasePath = join(directory, "opencode.db")
  const sourcePath = join(directory, "session-reconciler.db")
  const backupDirectory = join(directory, "backups")
  const db = new Database(databasePath)
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT,
    metadata TEXT, time_archived INTEGER, time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT);`)
  const own = (sessionID: string, lifecycle: string, extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1, sessionID, lifecycle, ...extra,
  })
  const insert = db.query("INSERT INTO session VALUES (?, ?, '/project', 'Title', ?, ?, 1234)")
  insert.run("ses_open", null, null, null)
  insert.run("ses_reopen", null, JSON.stringify({ [METADATA_KEY]: own("ses_reopen", "stashed", {
    terminal: "closed", priority: 9, future: { keep: true },
  }), another: { nested: [1, "preserved"] } }), null)
  insert.run("ses_closed", null, JSON.stringify({ [METADATA_KEY]: own("ses_closed", "open", {
    terminal: "open", priority: 4, extension: "untouched",
  }), another: { keep: true } }), 900)
  insert.run("ses_stash", null, null, null)
  // Semantically unchanged metadata retains its exact original formatting.
  insert.run("ses_unchanged", null, JSON.stringify({ unrelated: "keep", [METADATA_KEY]: own("ses_unchanged", "open") }, null, 2), null)
  insert.run("ses_fork", null, JSON.stringify({ [METADATA_KEY]: own("ses_original", "open", {
    terminal: "open", priority: 99, inherited: "discard",
  }), another: "preserve" }), null)
  // Data outside the migration scope must neither be validated nor rewritten.
  insert.run("ses_unmapped", null, "not valid json", null)
  insert.run("ses_child", "ses_open", "also invalid", null)
  db.query("INSERT INTO message VALUES ('message', 'ses_closed', ?)").run('{"role":"user","text":"history is preserved"}')
  db.close()

  const source = new Database(sourcePath)
  source.exec(`CREATE TABLE intent_session(session_id TEXT PRIMARY KEY, status TEXT, profile TEXT, parent_session_id TEXT)`)
  const intent = source.query("INSERT INTO intent_session VALUES (?, ?, ?, ?)")
  intent.run("ses_open", "open", "personal", null)
  intent.run("ses_reopen", "reopen", "personal", null)
  intent.run("ses_closed", "closed", "personal", null)
  intent.run("ses_stash", "stash", "gentle-ai", null)
  intent.run("ses_unchanged", "open", "personal", null)
  intent.run("ses_fork", "closed", "personal", null)
  intent.run("ses_child", "stash", "personal", "ses_open")
  intent.run("ses_missing", "closed", "personal", null)
  source.close()
  return { directory, databasePath, sourcePath, backupDirectory }
}

function metadata(databasePath: string): Map<string, string | null> {
  const db = new Database(databasePath, { readonly: true })
  try {
    return new Map(db.query<{ id: string; metadata: string | null }, []>("SELECT id, metadata FROM session ORDER BY id")
      .all().map((row) => [row.id, row.metadata]))
  } finally { db.close() }
}

const counts = {
  sourceRows: 8, nativeRoots: 7, matchedRoots: 6, sourceChildren: 1, sourceMissing: 1,
  nativeWithoutSource: 1, changed: 5, unchanged: 1,
  lifecycleCounts: { open: 3, archived: 2, stashed: 1 },
}

test("migration dry run maps all profiles and counts exclusions without writes or backup files", () => {
  const paths = fixture()
  const before = readFileSync(paths.databasePath)
  const sourceBefore = readFileSync(paths.sourcePath)
  const report = migrateLifecycle(paths)
  expect(report).toMatchObject(counts)
  expect(report.backupPath).toBeUndefined()
  expect(readFileSync(paths.databasePath)).toEqual(before)
  expect(readFileSync(paths.sourcePath)).toEqual(sourceBefore)
  expect(readdirSync(paths.directory).sort()).toEqual(["opencode.db", "session-reconciler.db"])
})

test("migration applies organization only and preserves terminal, priorities, history and timestamps", () => {
  const paths = fixture()
  const before = metadata(paths.databasePath)
  const sourceBefore = readFileSync(paths.sourcePath)
  expect(migrateLifecycle({ ...paths, apply: true })).toMatchObject(counts)
  const after = metadata(paths.databasePath)
  expect(JSON.parse(after.get("ses_open")!)).toEqual({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_open", lifecycle: "open",
  } })
  expect(JSON.parse(after.get("ses_reopen")!)).toEqual({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_reopen", lifecycle: "open", terminal: "closed", priority: 9, future: { keep: true },
  }, another: { nested: [1, "preserved"] } })
  expect(JSON.parse(after.get("ses_closed")!)).toEqual({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_closed", lifecycle: "archived", terminal: "open", priority: 4, extension: "untouched",
  }, another: { keep: true } })
  expect(JSON.parse(after.get("ses_stash")!)[METADATA_KEY]).toEqual({
    schemaVersion: 1, sessionID: "ses_stash", lifecycle: "stashed",
  })
  expect(JSON.parse(after.get("ses_fork")!)).toEqual({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_fork", lifecycle: "archived",
  }, another: "preserve" })
  for (const id of ["ses_unchanged", "ses_unmapped", "ses_child"]) expect(after.get(id)).toEqual(before.get(id))
  expect(after.has("ses_missing")).toBe(false)
  const db = new Database(paths.databasePath, { readonly: true })
  try {
    expect(db.query("SELECT count(*) AS count FROM session WHERE time_updated = 1234").get()).toEqual({ count: 8 })
    expect(db.query("SELECT id,time_archived FROM session WHERE time_archived IS NOT NULL").all())
      .toEqual([{ id: "ses_closed", time_archived: 900 }])
    expect(db.query("SELECT * FROM message").all()).toEqual([{
      id: "message", session_id: "ses_closed", data: '{"role":"user","text":"history is preserved"}',
    }])
  } finally { db.close() }
  expect(readFileSync(paths.sourcePath)).toEqual(sourceBefore)
})

test("migration records private exact before and after images and reruns without a new backup", () => {
  const paths = fixture()
  const before = metadata(paths.databasePath)
  const report = migrateLifecycle({ ...paths, apply: true })
  expect(report.backupPath).toBeDefined()
  const backupPath = report.backupPath!
  expect((statSync(backupPath).mode & 0o777)).toBe(0o600)
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as {
    entries: Array<{ sessionID: string; legacyStatus: string; beforeMetadata: string | null; afterMetadata: string }>
  }
  expect(backup.entries).toHaveLength(5)
  const after = metadata(paths.databasePath)
  const legacy: Record<string, string> = {
    ses_open: "open", ses_reopen: "reopen", ses_closed: "closed", ses_stash: "stash", ses_fork: "closed",
  }
  expect(backup.entries.map((entry) => entry.sessionID).sort()).toEqual(Object.keys(legacy).sort())
  for (const entry of backup.entries) {
    expect(entry.legacyStatus).toBe(legacy[entry.sessionID]!)
    expect(entry.beforeMetadata).toEqual(before.get(entry.sessionID) ?? null)
    expect(entry.afterMetadata).toBe(after.get(entry.sessionID)!)
  }
  const afterBytes = readFileSync(paths.databasePath)
  const files = readdirSync(paths.backupDirectory)
  const repeated = migrateLifecycle({ ...paths, apply: true })
  expect(repeated).toMatchObject({ ...counts, changed: 0, unchanged: 6 })
  expect(repeated.backupPath).toBeUndefined()
  expect(readFileSync(paths.databasePath)).toEqual(afterBytes)
  expect(readdirSync(paths.backupDirectory)).toEqual(files)
})

test.each([
  "not JSON",
  "[]",
  "null",
  JSON.stringify({ [METADATA_KEY]: null }),
  JSON.stringify({ [METADATA_KEY]: { schemaVersion: 2, sessionID: "ses_z_bad", lifecycle: "open" } }),
  JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_z_bad", lifecycle: "open", terminal: "unknown" } }),
  JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: "ses_z_bad", lifecycle: "open", priority: -1 } }),
])("invalid mapped metadata aborts the complete migration before backup: %s", (invalidMetadata) => {
  const paths = fixture()
  const db = new Database(paths.databasePath)
  db.query("INSERT INTO session VALUES ('ses_z_bad', NULL, '/project', 'Invalid', ?, NULL, 1234)").run(invalidMetadata)
  db.close()
  const source = new Database(paths.sourcePath)
  source.exec("INSERT INTO intent_session VALUES ('ses_z_bad', 'closed', 'personal', NULL)")
  source.close()
  const before = readFileSync(paths.databasePath)
  const sourceBefore = readFileSync(paths.sourcePath)
  for (const apply of [false, true]) {
    expect(() => migrateLifecycle({ ...paths, apply })).toThrow()
    expect(readFileSync(paths.databasePath)).toEqual(before)
    expect(readFileSync(paths.sourcePath)).toEqual(sourceBefore)
    expect(existsSync(paths.backupDirectory)).toBe(false)
  }
})

test("a database write failure rolls back every root and retains the before-image backup", () => {
  const paths = fixture()
  const db = new Database(paths.databasePath)
  db.exec(`CREATE TRIGGER fail_migration BEFORE UPDATE OF metadata ON session
    WHEN NEW.id = 'ses_stash' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`)
  db.close()
  const before = metadata(paths.databasePath)
  expect(() => migrateLifecycle({ ...paths, apply: true })).toThrow("fixture failure")
  expect(metadata(paths.databasePath)).toEqual(before)
  expect(readdirSync(paths.backupDirectory)).toHaveLength(1)
})

test("a backup failure prevents database updates", () => {
  const paths = fixture()
  writeFileSync(paths.backupDirectory, "not a directory")
  const before = readFileSync(paths.databasePath)
  expect(() => migrateLifecycle({ ...paths, apply: true })).toThrow()
  expect(readFileSync(paths.databasePath)).toEqual(before)
})

test("missing source or destination databases are never created, in either mode", () => {
  const paths = fixture()
  const before = readFileSync(paths.databasePath)
  const missingSource = join(paths.directory, "missing-source.db")
  const missingDatabase = join(paths.directory, "missing-opencode.db")
  for (const apply of [false, true]) {
    expect(() => migrateLifecycle({ ...paths, sourcePath: missingSource, apply })).toThrow()
    expect(() => migrateLifecycle({ ...paths, databasePath: missingDatabase, apply })).toThrow()
    expect(existsSync(missingSource)).toBe(false)
    expect(existsSync(missingDatabase)).toBe(false)
    expect(existsSync(paths.backupDirectory)).toBe(false)
    expect(readFileSync(paths.databasePath)).toEqual(before)
  }
})
