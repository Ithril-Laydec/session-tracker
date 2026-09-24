import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { METADATA_KEY } from "./model"
import { listRecoverySessions, readRecoveryInfo, saveRecoveryInfo, saveRecoveryInfoResult } from "./recovery"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const placement = { slot: 4, output: "HDMI-A-0", monitorIndex: 1 }

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "tracker-recovery-")); directories.push(directory)
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT,
    time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message(id TEXT, data TEXT);
    INSERT INTO message VALUES ('m', 'untouched')`)
  const insert = db.query("INSERT INTO session VALUES (?, ?, '/project', 'Title', ?, 1234, NULL)")
  const metadata = (id: string, lifecycle = "open", terminal = "open") => ({ other: { value: true }, [METADATA_KEY]: {
    schemaVersion: 1, sessionID: id, lifecycle, terminal, priority: 7, future: "kept",
  } })
  insert.run("ses_open", null, JSON.stringify(metadata("ses_open")))
  insert.run("ses_archived", null, JSON.stringify(metadata("ses_archived", "archived")))
  insert.run("ses_stashed", null, JSON.stringify(metadata("ses_stashed", "stashed")))
  insert.run("ses_closed", null, JSON.stringify(metadata("ses_closed", "open", "closed")))
  insert.run("ses_child", "ses_open", JSON.stringify(metadata("ses_child")))
  insert.run("ses_fork", null, JSON.stringify(metadata("ses_open")))
  insert.run("ses_legacy", null, JSON.stringify({ other: true }))
  insert.run("ses_broken", null, "not json")
  insert.run("ses_array", null, "[]")
  insert.run("ses_future", null, JSON.stringify({ [METADATA_KEY]: { ...metadata("ses_future")[METADATA_KEY], schemaVersion: 2 } }))
  db.close()
  return { directory, path }
}

function readRow(path: string, id = "ses_open") {
  const db = new Database(path, { readonly: true })
  try { return db.query<{ metadata: string; time_updated: number; time_archived: number | null }, [string]>(
    "SELECT metadata,time_updated,time_archived FROM session WHERE id=?",
  ).get(id)! } finally { db.close() }
}

test("restores every own root with open terminal, including archived and stashed", async () => {
  const { path } = await fixture()
  expect(listRecoverySessions(path)).toEqual(["ses_archived", "ses_open", "ses_stashed"].map((sessionID) => ({
    sessionID, directory: "/project", title: "Title",
  })))
})

test("restores the hundredth logical slot while preserving existing recovery positions", async () => {
  const { path } = await fixture()
  const last = { ...placement, slot: 100 }
  saveRecoveryInfo(path, "ses_open", { profile: "personal", placement: last })
  saveRecoveryInfo(path, "ses_archived", { profile: "gentle-ai", placement })
  const sessions = listRecoverySessions(path)
  expect(sessions.find((row) => row.sessionID === "ses_open")!.recovery?.placement).toEqual(last)
  expect(sessions.find((row) => row.sessionID === "ses_archived")!.recovery?.placement).toEqual(placement)
})

test("recovery parsing tolerates missing profile and ignores malformed placements", () => {
  expect(readRecoveryInfo(undefined)).toBeUndefined()
  expect(readRecoveryInfo([])).toBeUndefined()
  expect(readRecoveryInfo({ placement })).toEqual({ profile: "personal", placement })
  expect(readRecoveryInfo({ profile: "gentle-ai", placement })).toEqual({ profile: "gentle-ai", placement })
  expect(readRecoveryInfo({ profile: "untrusted-command", placement: { ...placement, slot: 101 } })).toEqual({ profile: "personal" })
  for (const value of [{ ...placement, slot: 0 }, { ...placement, slot: 1.5 }, { ...placement, output: "" },
    { ...placement, output: "HDMI\nexec evil" }, { ...placement, monitorIndex: -1 }]) {
    expect(readRecoveryInfo({ placement: value })).toEqual({ profile: "personal" })
  }
})

test("placement writes preserve unrelated metadata, tracker state, timestamps and messages", async () => {
  const { path } = await fixture()
  const original = readRow(path)
  expect(saveRecoveryInfo(path, "ses_open", { profile: "gentle-ai", placement })).toBe(true)
  expect(readRow(path)).toEqual({ ...original, metadata: JSON.stringify({
    ...JSON.parse(original.metadata), [METADATA_KEY]: {
      ...JSON.parse(original.metadata)[METADATA_KEY], recovery: { profile: "gentle-ai", placement },
    },
  }) })
  expect(listRecoverySessions(path).find((row) => row.sessionID === "ses_open")!.recovery).toEqual({ profile: "gentle-ai", placement })
  expect(saveRecoveryInfo(path, "ses_open", { profile: "gentle-ai", placement })).toBe(false)
  const db = new Database(path, { readonly: true })
  try { expect(db.query("SELECT * FROM message").all()).toEqual([{ id: "m", data: "untouched" }]) } finally { db.close() }
})

test("profile-only updates preserve previous placement and unknown recovery fields", async () => {
  const { path } = await fixture()
  const row = readRow(path), metadata = JSON.parse(row.metadata)
  metadata[METADATA_KEY].recovery = { placement, future: { value: 9 }, profile: "gentle-ai" }
  const db = new Database(path)
  db.query("UPDATE session SET metadata=? WHERE id='ses_open'").run(JSON.stringify(metadata)); db.close()
  expect(saveRecoveryInfo(path, "ses_open", { profile: "personal" })).toBe(true)
  expect(JSON.parse(readRow(path).metadata)[METADATA_KEY].recovery).toEqual({ placement, future: { value: 9 }, profile: "personal" })
  expect(saveRecoveryInfo(path, "ses_open", { profile: "personal" })).toBe(false)
})

test("unsupported and missing roots cannot inherit, create or rewrite tracker intent", async () => {
  const { directory, path } = await fixture()
  for (const id of ["ses_child", "ses_fork", "ses_legacy", "ses_broken", "ses_array", "ses_future", "missing"]) {
    expect(saveRecoveryInfo(path, id, { profile: "personal", placement })).toBe(false)
  }
  expect(() => saveRecoveryInfo(path, "ses_open", { profile: "personal", placement: { ...placement, slot: 101 } })).toThrow()
  expect(() => saveRecoveryInfo(join(directory, "missing.db"), "ses_open", { profile: "personal" })).toThrow()
  expect(await readdir(directory)).toEqual(["opencode.db"])
  expect(listRecoverySessions(path)).toHaveLength(3)
})

test("capture distinguishes an already saved position from a not-yet-tracked conversation", async () => {
  const { path } = await fixture()
  const info = { profile: "personal" as const, placement }
  expect(saveRecoveryInfoResult(path, "ses_open", info)).toBe("changed")
  const saved = readRow(path)
  expect(saveRecoveryInfoResult(path, "ses_open", info)).toBe("unchanged")
  expect(readRow(path)).toEqual(saved)
  for (const id of ["ses_child", "ses_fork", "ses_legacy", "ses_broken", "ses_array", "ses_future", "missing"]) {
    expect(saveRecoveryInfoResult(path, id, info)).toBe("untracked")
  }
  // A snapshot can arrive before its first tracker metadata commit. The capturer
  // must retry this case rather than treating it as a cached successful no-op.
  const db = new Database(path)
  db.query("UPDATE session SET metadata=? WHERE id='ses_legacy'").run(JSON.stringify({ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "ses_legacy", lifecycle: "open", terminal: "open",
  } }))
  db.close()
  expect(saveRecoveryInfoResult(path, "ses_legacy", info)).toBe("changed")
  expect(saveRecoveryInfoResult(path, "ses_legacy", info)).toBe("unchanged")
  expect(saveRecoveryInfo(path, "ses_legacy", info)).toBe(false)
})
