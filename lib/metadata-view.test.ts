import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyStoredStates } from "./metadata-view"
import { parseSnapshot, type DesktopSnapshot, type SnapshotFile } from "./desktop"
import { METADATA_KEY, type StoredTrackerState } from "./model"

const temporary: string[] = []
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tracker-metadata-view-")); temporary.push(directory)
  const path = join(directory, "opencode.db")
  const database = new Database(path)
  database.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT)")
  const state: StoredTrackerState = { schemaVersion: 1, sessionID: "same", lifecycle: "archived", terminal: "closed", priority: 0 }
  database.query("INSERT INTO session VALUES ('same',NULL,'/project','OC',?)").run(JSON.stringify({ [METADATA_KEY]: state }))
  database.close()
  return path
}

function snapshot(client?: "codex" | "claude"): SnapshotFile {
  const content: DesktopSnapshot = {
    schemaVersion: 1, instanceID: client ?? "opencode",
    process: { pid: 1, startTicks: "1", bootID: "boot" }, kitty: null,
    observation: {
      sessionID: "same", ...(client ? { client } : {}), title: "Fixture", directory: "/project",
      lifecycle: "open", terminal: "open", activity: "asking", observedAt: 1,
    },
  }
  return { content, modifiedAt: 1 }
}

const codexState: StoredTrackerState = { schemaVersion: 1, sessionID: "same", lifecycle: "stashed", terminal: "open", priority: 3 }
const observations = (files: SnapshotFile[]) => files.map((file) => parseSnapshot(file.content)!.observation)

test("same native ID in different clients reads independent authoritative state", () => {
  const path = fixture()
  const calls: string[] = []
  const result = observations(applyStoredStates(path, [snapshot(), snapshot("codex"), snapshot("codex")], {
    codexDatabasePath: "/codex/state_5.sqlite", readCodexState(database, id) {
      calls.push(`${database}:${id}`); return codexState
    },
  }))
  expect(result.map(({ lifecycle, terminal }) => [lifecycle, terminal])).toEqual([
    ["archived", "closed"], ["stashed", "open"], ["stashed", "open"],
  ])
  expect(result.every(({ activity }) => activity === "asking")).toBe(true)
  expect(calls).toEqual(["/codex/state_5.sqlite:same"])
})

test("unavailable Codex metadata degrades only Codex while retaining OpenCode native state", () => {
  const result = observations(applyStoredStates(fixture(), [snapshot(), snapshot("codex")], {
    readCodexState() { throw new Error("incompatible native schema") },
  }))
  expect(result[0]!.lifecycle).toBe("archived")
  expect(result[0]!.activity).toBe("asking")
  expect(result[0]!.error).toBeUndefined()
  expect(result[1]!.activity).toBeNull()
  expect(result[1]!.lifecycle).toBe("open")
  expect(result[1]!.error).toContain("incompatible native schema")
})

test("unavailable OpenCode metadata does not hide Codex, and no OC database is needed for Codex-only snapshots", () => {
  const directory = mkdtempSync(join(tmpdir(), "tracker-metadata-missing-")); temporary.push(directory)
  const sources = { readCodexState: () => codexState }
  const result = observations(applyStoredStates(join(directory, "absent.db"), [snapshot(), snapshot("codex")], sources))
  expect(result[0]!.activity).toBeNull()
  expect(result[1]!.activity).toBe("asking")
  expect(result[1]!.lifecycle).toBe("stashed")
  expect(result[1]!.error).toBeUndefined()
  expect(observations(applyStoredStates(join(directory, "absent.db"), [snapshot("codex")], sources))).toEqual([result[1]!])
})

test("missing state and unselected Codex database cannot borrow matching OpenCode metadata", () => {
  const codex = snapshot("codex")
  ;(codex.content as DesktopSnapshot).codexDatabasePath = "/other-home/state_5.sqlite"
  let calls = 0
  const result = observations(applyStoredStates(fixture(), [snapshot(), codex, snapshot("codex")], {
    codexDatabasePath: "/selected/state_5.sqlite", readCodexState() { calls++; return undefined },
  }))
  expect(result).toHaveLength(1)
  expect(result[0]!.client).toBeUndefined()
  expect(calls).toBe(1)
})

test("invalid metadata stays hidden rather than being mistaken for a database outage", () => {
  const path = fixture()
  const database = new Database(path)
  database.query("UPDATE session SET metadata=?").run("{bad-json")
  database.close()
  expect(applyStoredStates(path, [snapshot()])).toEqual([])
})


test("healthy Claude metadata is independent of Codex metadata failure", async () => {
  const { mutateClaude, putEntry } = await import("./claude/store")
  const path=fixture(),store=join(path,"..","claude.sqlite")
  mutateClaude(store,db=>putEntry(db,{client:"claude",schemaVersion:1,sessionID:"same",directory:"/project",title:"Claude",lifecycle:"open",terminal:"open",priority:0,lastActivityAt:1,updatedAt:1,degraded:false}))
  const result=observations(applyStoredStates(path,[snapshot("claude"),snapshot("codex")],{claudeStorePath:store,codexDatabasePath:"/missing-codex.sqlite",readCodexState(){throw new Error("Codex unavailable")}}))
  expect(result.find(row=>row.client==="claude")!.activity).toBe("asking")
  expect(result.find(row=>row.client==="claude")!.error).toBeUndefined()
  expect(result.find(row=>row.client==="codex")!.activity).toBeNull()
})
