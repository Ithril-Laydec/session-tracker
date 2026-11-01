import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listCodexRootSessions, getCodexRootSession, readCodexLastActivities, resolveCodexHookThread } from "./catalog"
import { CODEX_ATTACHMENT_TYPE, readCodexRawState, readCodexState, setCodexPriorities, updateCodexState } from "./store"
import type { CodexRpc } from "./rpc"
import { listCodexRecoverySessions, saveCodexRecoveryInfoResult } from "./recovery"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-store-")); directories.push(home)
  const path = join(home, "state_5.sqlite")
  const db = new Database(path)
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER,
    updated_at_ms INTEGER,recency_at INTEGER,recency_at_ms INTEGER,name TEXT,rollout_path TEXT);
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);
    CREATE TABLE thread_attachments(id TEXT PRIMARY KEY,thread_id TEXT,attachment_type TEXT,identity_key TEXT,payload TEXT,
      UNIQUE(thread_id,attachment_type,identity_key));`)
  function root(id: string, source = "cli", archived = 0) {
    db.query("INSERT INTO threads VALUES(?,?,?,?,?,10,10001,9,9001,NULL,?)").run(id, "/project", `Title ${id}`, source, archived, join(home, `${id}.jsonl`))
  }
  function attachment(id: string, payload: unknown, identityKey: string = crypto.randomUUID(), type = CODEX_ATTACHMENT_TYPE) {
    db.query("INSERT INTO thread_attachments VALUES(?,?,?,?,?)").run(crypto.randomUUID(), id, type, identityKey, JSON.stringify(payload))
  }
  const calls: string[] = []
  let failAdd = false, failRemove = false, closed = 0, opens = 0
  const openRpc = async (): Promise<CodexRpc> => {
    opens++
    return {
      async request<T>(method: string, params: unknown): Promise<T> {
        const p = params as { threadId: string; attachmentType: string; identityKey: string; payload: unknown }
        calls.push(method)
        if (method === "thread/attachment/list") {
          const data = db.query<{ id: string; attachmentType: string; identityKey: string; payload: string }, [string]>(
            "SELECT id,attachment_type AS attachmentType,identity_key AS identityKey,payload FROM thread_attachments WHERE thread_id=?",
          ).all(p.threadId).map((row) => ({ ...row, payload: JSON.parse(row.payload) }))
          return { data, nextCursor: null } as T
        }
        if (method === "thread/attachment/add") {
          if (failAdd) throw new Error("injected add failure")
          attachment(p.threadId, p.payload, p.identityKey, p.attachmentType)
          return { outcome: "created", attachment: { id: "created", identityKey: p.identityKey, payload: p.payload } } as T
        }
        if (method === "thread/attachment/remove") {
          if (failRemove) throw new Error("injected cleanup failure")
          db.query("DELETE FROM thread_attachments WHERE thread_id=? AND attachment_type=? AND identity_key=?").run(p.threadId, p.attachmentType, p.identityKey)
          return {} as T
        }
        throw new Error(`Unexpected ${method}`)
      },
      async close() { closed++ },
    }
  }
  return { home, path, db, root, attachment, calls, openRpc, get opens() { return opens }, get closed() { return closed },
    set failAdd(value: boolean) { failAdd = value }, set failRemove(value: boolean) { failRemove = value } }
}
function journal(sessionID: string, revision: number, state: Record<string, unknown> = {}) {
  return { journalVersion: 1, sessionID, revision, state: { schemaVersion: 1, sessionID, lifecycle: "open", ...state } }
}

test("native catalog includes historical roots, excludes both source and edge subagents, and keeps native activity", () => {
  const f = fixture()
  try {
    f.root("cli"); f.root("json-cli", '"cli"'); f.root("archive", "cli", 1)
    f.root("child", '{"subagent":{"thread_spawn":{"parent_thread_id":"cli"}}}')
    f.root("edge-child"); f.db.exec("INSERT INTO thread_spawn_edges VALUES('cli','edge-child')")
    f.root("bad-source", "{invalid")
    f.db.exec("UPDATE threads SET name='Renamed' WHERE id='cli'")
    const rows = listCodexRootSessions(f.path)
    expect(rows.map((row) => row.sessionID)).toEqual(["archive", "cli", "json-cli"])
    expect(rows.find((row) => row.sessionID === "cli")).toMatchObject({ client: "codex", title: "Renamed", terminal: null, lastActivityAt: 9001, updatedAt: 10001 })
    expect(rows[0]!.lifecycle).toBe("archived")
    expect(getCodexRootSession(f.path, "child")).toBeUndefined()
    expect(getCodexRootSession(f.path, "absent")).toBeUndefined()
    expect(readCodexLastActivities(f.path, ["cli", "missing"])).toEqual({ cli: 9001, missing: null })
  } finally { f.db.close() }
})

test("native Codex provider and model identify local sessions without tracker metadata", () => {
  const f = fixture()
  try {
    f.root("local"); f.root("cloud")
    f.db.exec("ALTER TABLE threads ADD COLUMN model_provider TEXT; ALTER TABLE threads ADD COLUMN model TEXT")
    f.db.query("UPDATE threads SET model_provider=?, model=? WHERE id=?").run("ollama", "qwen3:14b", "local")
    f.db.query("UPDATE threads SET model_provider=?, model=? WHERE id=?").run("openai", "gpt-6-sol", "cloud")
    expect(getCodexRootSession(f.path, "local")).toMatchObject({ localProvider: "ollama", localModel: "qwen3:14b" })
    expect(getCodexRootSession(f.path, "cloud")?.localProvider).toBeUndefined()
    f.db.query("UPDATE threads SET model=NULL WHERE id=?").run("local")
    expect(getCodexRootSession(f.path, "local")).toMatchObject({ localProvider: "ollama" })
    expect(getCodexRootSession(f.path, "local")?.localModel).toBeUndefined()
  } finally { f.db.close() }
})

test("hook identity requires the root's native transcript and never trusts the parent's shared session id", () => {
  const f = fixture()
  try {
    f.root("root"); f.root("child", '{"subagent":"review"}')
    expect(resolveCodexHookThread(f.path, "root", join(f.home, "root.jsonl"))).toBe("root")
    expect(resolveCodexHookThread(f.path, "root", join(f.home, "child.jsonl"))).toBeUndefined()
    expect(resolveCodexHookThread(f.path, "child", join(f.home, "child.jsonl"))).toBeUndefined()
    expect(resolveCodexHookThread(f.path, "root", "/untrusted/arbitrary")).toBeUndefined()
    expect(resolveCodexHookThread(f.path, "root")).toBeUndefined()
  } finally { f.db.close() }
})

test("fork owners are ignored, newest explicit revision wins, and malformed namespaces degrade only their row", () => {
  const f = fixture()
  try {
    f.root("a"); f.root("fork"); f.root("corrupt"); f.root("future")
    f.attachment("a", journal("a", 20, { lifecycle: "stashed", terminal: "open", priority: 4 }))
    f.attachment("a", journal("a", 2, { terminal: "closed" }))
    f.attachment("fork", journal("a", 21, { terminal: "open" }))
    f.attachment("corrupt", null)
    f.attachment("future", { ...journal("future", 1), journalVersion: 2 })
    const rows = listCodexRootSessions(f.path)
    expect(rows.find((row) => row.sessionID === "a")).toMatchObject({ lifecycle: "stashed", terminal: "open", priority: 4 })
    expect(rows.find((row) => row.sessionID === "fork")).toMatchObject({ lifecycle: "open", terminal: null, degraded: false })
    expect(rows.filter((row) => row.degraded).map((row) => row.sessionID)).toEqual(["corrupt", "future"])
    expect(() => readCodexState(f.path, "future")).toThrow("Journal")
    expect(readCodexState(f.path, "missing")).toBeUndefined()
  } finally { f.db.close() }
})

test("readers never create a missing database and reject unknown native schemas", () => {
  const f = fixture()
  try {
    const missing = join(f.home, "missing.sqlite")
    expect(() => listCodexRootSessions(missing)).toThrow()
    expect(existsSync(missing)).toBe(false)
    f.db.exec("DROP TABLE threads; CREATE TABLE threads(id TEXT)")
    expect(() => listCodexRootSessions(f.path)).toThrow("Esquema")
  } finally { f.db.close() }
})

test("state patches preserve recovery and future fields, commit before GC and never edit native activity", async () => {
  const f = fixture()
  try {
    f.root("a")
    f.attachment("a", journal("a", 1, { terminal: "open", future: { keep: true }, recovery: { placement: { slot: 2 } } }))
    f.attachment("a", { keep: "unrelated" }, "other", "another-plugin")
    const before = f.db.query("SELECT * FROM threads").all()
    await updateCodexState({ databasePath: f.path, codexHome: f.home, sessionID: "a", openRpc: f.openRpc, update: () => ({ lifecycle: "stashed" }) })
    expect(readCodexRawState(f.path, "a")).toMatchObject({ lifecycle: "stashed", terminal: "open", future: { keep: true }, recovery: { placement: { slot: 2 } } })
    expect(f.calls).toEqual(["thread/attachment/list", "thread/attachment/add", "thread/attachment/remove"])
    expect(f.db.query("SELECT * FROM threads").all()).toEqual(before)
    expect(f.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM thread_attachments").get()!.count).toBe(2)
    expect(f.closed).toBe(1)
  } finally { f.db.close() }
})

test("failed commits retain old state; failed cleanup leaves a readable newer committed revision", async () => {
  const f = fixture()
  try {
    f.root("a"); f.attachment("a", journal("a", 1, { priority: 1 }))
    const options = { databasePath: f.path, codexHome: f.home, sessionID: "a", openRpc: f.openRpc, update: () => ({ priority: 2 }) }
    f.failAdd = true
    await expect(updateCodexState(options)).rejects.toThrow("injected add")
    expect(readCodexState(f.path, "a")!.priority).toBe(1)
    expect(f.calls).not.toContain("thread/attachment/remove")
    f.failAdd = false; f.failRemove = true
    await updateCodexState(options)
    expect(readCodexState(f.path, "a")!.priority).toBe(2)
    f.failRemove = false
    await updateCodexState({ ...options, update: () => ({ priority: 3 }) })
    expect(readCodexState(f.path, "a")!.priority).toBe(3)
    expect(f.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM thread_attachments").get()!.count).toBe(1)
  } finally { f.db.close() }
})

test("concurrent patches use fresh locked state and preserve both edits", async () => {
  const f = fixture()
  try {
    f.root("a")
    const options = { databasePath: f.path, codexHome: f.home, sessionID: "a", openRpc: f.openRpc }
    await Promise.all([
      updateCodexState({ ...options, update: () => ({ terminal: "open" }) }),
      updateCodexState({ ...options, update: () => ({ priority: 7 }) }),
    ])
    expect(readCodexState(f.path, "a")).toMatchObject({ terminal: "open", priority: 7 })
  } finally { f.db.close() }
})

test("writers reject subagents and unsupported metadata without adding or deleting attachments", async () => {
  const f = fixture()
  try {
    f.root("child", '{"subagent":"review"}'); f.root("future")
    f.attachment("future", journal("future", 1, { schemaVersion: 2 }))
    const options = { databasePath: f.path, codexHome: f.home, openRpc: f.openRpc, update: () => ({ priority: 2 }) }
    await expect(updateCodexState({ ...options, sessionID: "child" })).rejects.toThrow("principal")
    expect(f.opens).toBe(0)
    await expect(updateCodexState({ ...options, sessionID: "future" })).rejects.toThrow("metadata")
    expect(f.calls).toEqual(["thread/attachment/list"])
  } finally { f.db.close() }
})

test("fork state starts fresh and cannot inherit the parent's terminal or recovery", async () => {
  const f = fixture()
  try {
    f.root("fork"); f.attachment("fork", journal("parent", 5, { terminal: "open", recovery: { placement: { slot: 3 } } }))
    await updateCodexState({ databasePath: f.path, codexHome: f.home, sessionID: "fork", openRpc: f.openRpc, update: () => ({ priority: 2 }) })
    expect(readCodexRawState(f.path, "fork")).toEqual({ schemaVersion: 1, sessionID: "fork", lifecycle: "open", priority: 2 })
  } finally { f.db.close() }
})

test("priority batch validates every row before changing anything and accepts idempotent replay", async () => {
  const f = fixture()
  try {
    f.root("a"); f.root("b")
    f.attachment("a", journal("a", 1, { priority: 5 })); f.attachment("b", journal("b", 1, { priority: 3 }))
    const options = { codexHome: f.home, openRpc: f.openRpc }
    await expect(setCodexPriorities(f.path, [{ sessionID: "a", priority: 3, expectedPriority: 5 }, { sessionID: "b", priority: 5, expectedPriority: 8 }], options)).rejects.toThrow("cambió")
    expect(f.opens).toBe(0)
    const updates = [{ sessionID: "a", priority: 3, expectedPriority: 5 }, { sessionID: "b", priority: 5, expectedPriority: 3 }]
    await setCodexPriorities(f.path, updates, options)
    await setCodexPriorities(f.path, updates, options)
    expect(readCodexState(f.path, "a")!.priority).toBe(3)
    expect(readCodexState(f.path, "b")!.priority).toBe(5)
    expect(f.calls.filter((method) => method === "thread/attachment/add")).toHaveLength(2)
  } finally { f.db.close() }
})

test("directory preferences persist through native attachments, including zero, without changing activity", async () => {
  const f = fixture()
  try {
    f.root("a"); f.attachment("a", journal("a", 1, {
      lifecycle: "stashed", terminal: "open", priority: 7, future: "keep", recovery: { placement: { slot: 3 } },
    }))
    const before = f.db.query("SELECT * FROM threads").all()
    const directoryPriority = { directory: "/project", revision: 1, value: 0 }
    const updates = [{ sessionID: "a", priority: 0, expectedPriority: 7, directoryPriority, expectedDirectoryPriority: null }]
    const options = { codexHome: f.home, openRpc: f.openRpc }
    await setCodexPriorities(f.path, updates, options)
    await setCodexPriorities(f.path, updates, options)
    expect(readCodexRawState(f.path, "a")).toMatchObject({
      lifecycle: "stashed", terminal: "open", priority: 0, future: "keep", directoryPriority, recovery: { placement: { slot: 3 } },
    })
    expect(listCodexRootSessions(f.path)[0]!.directoryPriority).toEqual(directoryPriority)
    expect(f.calls.filter((call) => call === "thread/attachment/add")).toHaveLength(1)
    await updateCodexState({ databasePath: f.path, sessionID: "a", ...options,
      update: () => ({ lifecycle: "open", terminal: "closed" }) })
    expect(readCodexState(f.path, "a")).toMatchObject({ lifecycle: "open", terminal: "closed", directoryPriority })
    expect(f.db.query("SELECT * FROM threads").all()).toEqual(before)
  } finally { f.db.close() }
})

test("directory preference CAS detects a changed revision before any batch RPC even with equal numeric priority", async () => {
  const f = fixture()
  try {
    f.root("a"); f.root("b")
    const old = { directory: "/project", revision: 1, value: 5 }
    const latest = { ...old, revision: 2 }
    f.attachment("a", journal("a", 1, { priority: 5, directoryPriority: latest }))
    const options = { codexHome: f.home, openRpc: f.openRpc }
    await expect(setCodexPriorities(f.path, [
      { sessionID: "b", priority: 8, expectedPriority: 0 },
      { sessionID: "a", priority: 5, expectedPriority: 0, directoryPriority: old, expectedDirectoryPriority: null },
    ], options)).rejects.toThrow("cambió")
    expect(f.opens).toBe(0)
    expect(readCodexState(f.path, "b")).toBeUndefined()
    expect(readCodexState(f.path, "a")!.directoryPriority).toEqual(latest)
    const lowered = { ...latest, revision: 3, value: 0 }
    await setCodexPriorities(f.path, [{ sessionID: "a", priority: 0, expectedPriority: 5,
      directoryPriority: lowered, expectedDirectoryPriority: latest }], options)
    expect(readCodexState(f.path, "a")).toMatchObject({ priority: 0, directoryPriority: lowered })
  } finally { f.db.close() }
})

test("Codex rejects invalid directory and expected priorities before opening RPC", async () => {
  const f = fixture()
  try {
    f.root("a")
    const valid = { directory: "/project", revision: 1, value: 0 }
    const options = { codexHome: f.home, openRpc: f.openRpc }
    for (const directoryPriority of [{ ...valid, revision: 0 }, { ...valid, directory: "relative" }, { ...valid, value: 1 }]) {
      await expect(setCodexPriorities(f.path, [{ sessionID: "a", priority: 0, directoryPriority }], options)).rejects.toThrow("inválidas")
    }
    await expect(setCodexPriorities(f.path, [{ sessionID: "a", priority: 0, directoryPriority: valid,
      expectedDirectoryPriority: { ...valid, revision: 0 } }], options)).rejects.toThrow("inválidas")
    await expect(setCodexPriorities(f.path, [{ sessionID: "a", priority: 0, expectedPriority: -1 }], options)).rejects.toThrow("inválidas")
    expect(f.opens).toBe(0)
    expect(readCodexState(f.path, "a")).toBeUndefined()
  } finally { f.db.close() }
})

test("recovery includes every terminal-open root regardless of organization and binds its source paths", () => {
  const f = fixture()
  try {
    for (const lifecycle of ["open", "archived", "stashed"]) {
      f.root(lifecycle); f.attachment(lifecycle, journal(lifecycle, 1, { lifecycle, terminal: "open" }))
    }
    f.root("closed"); f.attachment("closed", journal("closed", 1, { terminal: "closed" }))
    f.root("legacy"); f.root("child", '{"subagent":"review"}')
    f.attachment("child", journal("child", 1, { terminal: "open" }))
    f.db.exec("ALTER TABLE threads ADD COLUMN model_provider TEXT; ALTER TABLE threads ADD COLUMN model TEXT")
    f.db.query("UPDATE threads SET model_provider=?, model=? WHERE id=?").run("ollama", "qwen3:14b", "open")
    const rows = listCodexRecoverySessions(f.path, f.home)
    expect(rows.map((row) => row.sessionID)).toEqual(["archived", "open", "stashed"])
    for (const row of rows) {
      expect(row.client).toBe("codex")
      expect(row.recovery).toEqual({ codexHome: f.home, codexDatabasePath: f.path })
    }
    expect(rows.find((row) => row.sessionID === "open")).toMatchObject({ localProvider: "ollama", localModel: "qwen3:14b" })
  } finally { f.db.close() }
})

test("recovery saves slot 100 and merges unknown fields without changing intent or activity; no-op skips RPC", async () => {
  const f = fixture()
  try {
    f.root("a"); f.root("legacy")
    f.attachment("a", journal("a", 1, { recovery: { future: true, placement: { future: 9, slot: 2, output: "HDMI-1", monitorIndex: 0 } } }))
    const original = f.db.query("SELECT * FROM threads").all()
    const info = { codexHome: f.home, codexDatabasePath: f.path, placement: { slot: 100, output: "HDMI-2", monitorIndex: 1 } }
    expect(await saveCodexRecoveryInfoResult(f.path, "legacy", info, { openRpc: f.openRpc })).toBe("untracked")
    expect(f.opens).toBe(0)
    expect(await saveCodexRecoveryInfoResult(f.path, "a", info, { openRpc: f.openRpc })).toBe("changed")
    expect(readCodexRawState(f.path, "a")).toMatchObject({ recovery: { future: true, placement: { ...info.placement, future: 9 } } })
    expect(readCodexState(f.path, "a")!.terminal).toBeUndefined()
    expect(await saveCodexRecoveryInfoResult(f.path, "a", info, { openRpc: f.openRpc })).toBe("unchanged")
    expect(f.opens).toBe(1)
    expect(f.db.query("SELECT * FROM threads").all()).toEqual(original)
  } finally { f.db.close() }
})
