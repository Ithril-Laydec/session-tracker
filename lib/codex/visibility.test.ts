import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getCodexRootSession, listCodexRootSessions, resolveCodexHookThread } from "./catalog"
import { listCodexRecoverySessions } from "./recovery"
import { CODEX_ATTACHMENT_TYPE, readCodexState } from "./store"
import { readCodexEmptySessionIDs } from "./visibility"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-visibility-")); directories.push(home)
  const path = join(home, "state_5.sqlite"), historyPath = join(home, "thread_history_1.sqlite")
  const db = new Database(path), history = new Database(historyPath)
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, source TEXT, archived INTEGER,
    updated_at INTEGER, name TEXT, first_user_message TEXT, preview TEXT, tokens_used INTEGER,
    has_user_event INTEGER DEFAULT 0, history_mode TEXT, rollout_path TEXT);
    CREATE TABLE thread_attachments(id TEXT PRIMARY KEY,thread_id TEXT,attachment_type TEXT,identity_key TEXT,payload TEXT);`)
  history.exec(`CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,item_type TEXT,PRIMARY KEY(thread_id,turn_id,item_id));
    CREATE TABLE thread_realtime_items(thread_id TEXT,item_id TEXT,PRIMARY KEY(thread_id,item_id));
    CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);
    CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT);`)
  function add(id: string, overrides: Partial<{ title: string; name: string | null; first: string; preview: string; tokens: number; mode: string }> = {}) {
    const record = { title: "", name: null, first: "", preview: "", tokens: 0, mode: "paginated", ...overrides }
    const rollout = join(home, `${id}.jsonl`)
    const text = '{"type":"session_meta"}\n'
    writeFileSync(rollout, text)
    db.query(`INSERT INTO threads(id,cwd,title,source,archived,updated_at,name,first_user_message,preview,tokens_used,history_mode,rollout_path)
      VALUES(?,?,?,'cli',0,1,?,?,?,?,?,?)`).run(id, home, record.title, record.name, record.first, record.preview, record.tokens, record.mode, rollout)
    history.query("INSERT INTO thread_history_projection_state VALUES(?,?,1)").run(id, Buffer.byteLength(text))
    return rollout
  }
  return { home, path, historyPath, db, history, add, close: () => { db.close(); history.close() } }
}

test("only confirmed unused sessions are hidden; names, chat, shell and realtime history remain visible", () => {
  const f = fixture()
  try {
    f.add("unused"); f.add("settings"); f.add("cancelled")
    // Starting/cancelling a turn and changing settings do not establish content.
    f.history.query("INSERT INTO thread_turns VALUES(?,?,'interrupted')").run("cancelled", "turn")
    f.add("named", { name: "Chosen name" })
    f.add("literal-untitled", { name: "Untitled" })
    f.add("title", { title: "Untitled" })
    f.add("first-message", { first: "Message before title generation" })
    f.add("preview", { preview: "Native preview" })
    f.add("tokens", { tokens: 1 })
    f.add("shell-only"); f.add("unknown-content"); f.add("realtime")
    f.history.query("INSERT INTO thread_items VALUES(?,?,?,?)").run("shell-only", "turn", "item", "commandExecution")
    f.history.query("INSERT INTO thread_items VALUES(?,?,?,?)").run("unknown-content", "turn", "item", "futureNativeItem")
    f.history.query("INSERT INTO thread_realtime_items VALUES(?,?)").run("realtime", "item")
    expect([...readCodexEmptySessionIDs(f.path)].sort()).toEqual(["cancelled", "settings", "unused"])
    // Real chats also have has_user_event=0; it must not be the visibility flag.
    expect(f.db.query<{ events: number }, []>("SELECT SUM(has_user_event) AS events FROM threads").get()!.events).toBe(0)
  } finally { f.close() }
})

test("first interaction makes a formerly empty session visible without requiring a generated title", () => {
  const f = fixture()
  try {
    f.add("chat"); f.add("shell"); f.add("renamed")
    expect(readCodexEmptySessionIDs(f.path).size).toBe(3)
    f.db.exec("UPDATE threads SET first_user_message='Hello' WHERE id='chat'; UPDATE threads SET name='My work' WHERE id='renamed'")
    f.history.exec("INSERT INTO thread_items VALUES('shell','turn','item','commandExecution')")
    expect(readCodexEmptySessionIDs(f.path).size).toBe(0)
  } finally { f.close() }
})

test("lagging or missing projections and changed or missing rollouts remain visible", () => {
  const f = fixture()
  try {
    const lagging = f.add("lagging")
    appendFileSync(lagging, '{"type":"response_item"}\n')
    const truncated = f.add("truncated"); truncateSync(truncated, 1)
    const missing = f.add("missing"); rmSync(missing)
    f.add("no-projection"); f.history.exec("DELETE FROM thread_history_projection_state WHERE thread_id='no-projection'")
    f.add("invalid-offset"); f.history.exec("UPDATE thread_history_projection_state SET next_rollout_byte_offset=-1 WHERE thread_id='invalid-offset'")
    f.add("directory"); f.db.query("UPDATE threads SET rollout_path=? WHERE id='directory'").run(f.home)
    f.add("relative"); f.db.exec("UPDATE threads SET rollout_path='relative.jsonl' WHERE id='relative'")
    f.add("legacy", { mode: "legacy" }); f.add("new-format", { mode: "future" })
    f.add("empty")
    expect([...readCodexEmptySessionIDs(f.path)]).toEqual(["empty"])
  } finally { f.close() }
})

test("incomplete or incompatible native schemas keep conversations visible and never create databases", () => {
  const f = fixture()
  try {
    f.add("empty")
    const absent = join(f.home, "absent.sqlite")
    expect(readCodexEmptySessionIDs(absent).size).toBe(0)
    expect(existsSync(absent)).toBe(false)
    f.history.exec("DROP TABLE thread_realtime_items")
    expect(readCodexEmptySessionIDs(f.path).size).toBe(0)
    f.db.exec("ALTER TABLE threads DROP COLUMN first_user_message")
    expect(readCodexEmptySessionIDs(f.path).size).toBe(0)
  } finally { f.close() }
})

test("a missing history store is not created and a newer native store never falls back to a stale index", () => {
  const f = fixture()
  f.add("empty"); f.close()
  const next = join(f.home, "thread_history_2.sqlite")
  writeFileSync(next, "new native format")
  expect(readCodexEmptySessionIDs(f.path).size).toBe(0)
  rmSync(next)
  expect([...readCodexEmptySessionIDs(f.path)]).toEqual(["empty"])
  rmSync(f.historyPath)
  expect(readCodexEmptySessionIDs(f.path).size).toBe(0)
  expect(existsSync(f.historyPath)).toBe(false)
})

test("visibility is read-only and does not change root identity, terminal intent or recovery", () => {
  const f = fixture()
  const rollout = f.add("keep")
  f.db.query("INSERT INTO thread_attachments VALUES(?,?,?,?,?)").run("attachment", "keep", CODEX_ATTACHMENT_TYPE, "state", JSON.stringify({
    journalVersion: 1, sessionID: "keep", revision: 1,
    state: { schemaVersion: 1, sessionID: "keep", lifecycle: "stashed", terminal: "open", priority: 7 },
  }))
  f.close()
  const before = [f.path, f.historyPath, rollout].map((path) => readFileSync(path))
  expect([...readCodexEmptySessionIDs(f.path)]).toEqual(["keep"])
  expect(getCodexRootSession(f.path, "keep")).toMatchObject({ terminal: "open", lifecycle: "stashed", priority: 7 })
  expect(listCodexRootSessions(f.path)).toHaveLength(1)
  expect(resolveCodexHookThread(f.path, "keep", rollout)).toBe("keep")
  expect(readCodexState(f.path, "keep")).toMatchObject({ terminal: "open", lifecycle: "stashed" })
  expect(listCodexRecoverySessions(f.path, f.home).map((row) => row.sessionID)).toEqual(["keep"])
  expect([f.path, f.historyPath, rollout].map((path) => readFileSync(path))).toEqual(before)
})

test("an explicit SQLite location or symlink reads its adjacent history, without consulting the default Codex home", () => {
  const f = fixture()
  f.add("empty"); f.close()
  const aliases = join(f.home, "aliases"); mkdirSync(aliases)
  const alias = join(aliases, "custom-state.sqlite"); symlinkSync(f.path, alias)
  expect([...readCodexEmptySessionIDs(alias)]).toEqual(["empty"])
})
