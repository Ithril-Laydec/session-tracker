import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createActivityReader } from "./activity-reader"

test("activity helper reads requested native timestamps without writes and sees later content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "st-activity-reader-"))
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT); CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)")
  db.exec("INSERT INTO session VALUES ('root',NULL),('child','root')")
  const insert = db.query("INSERT INTO message VALUES (?,?,?,?)")
  insert.run("m1", "root", 100, JSON.stringify({ role: "assistant", time: { completed: 200 } }))
  insert.run("m2", "child", 999, JSON.stringify({ role: "user" }))
  const reader = createActivityReader(path)
  try {
    const before = await readFile(path)
    expect(await reader.read(["root", "child", "missing"])).toEqual({ root: 200, child: null, missing: null })
    expect(await readFile(path)).toEqual(before)
    insert.run("m3", "root", 300, JSON.stringify({ role: "user" }))
    expect(await reader.read(["root"])).toEqual({ root: 300 })
  } finally {
    reader.close()
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("closing a pending activity reader cancels it and missing databases are never created", async () => {
  const directory = await mkdtemp(join(tmpdir(), "st-activity-reader-close-"))
  const path = join(directory, "missing.db")
  const reader = createActivityReader(path)
  try {
    await expect(reader.read(["root"])).rejects.toThrow()
    expect(await Bun.file(path).exists()).toBe(false)
    const pending = reader.read(["root"])
    reader.close()
    await expect(pending).rejects.toThrow("closed")
    await expect(reader.read(["root"])).rejects.toThrow("closed")
  } finally {
    reader.close()
    await rm(directory, { recursive: true, force: true })
  }
})
