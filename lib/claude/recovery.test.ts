import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { listClaudeRecoverySessions } from "./recovery"
import { listClaudeRootSessions } from "./catalog"
import { listClaudeEntries, mutateClaude, putEntry, type ClaudeEntry } from "./store"

function fixture(run: (f: ReturnType<typeof setup>) => void) {
  const f = setup()
  try { run(f) } finally { rmSync(f.root, { recursive: true, force: true }) }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "claude-recovery-"))
  const home = join(root, "claude"), store = join(home, "session-tracker.sqlite")
  mkdirSync(join(home, "projects"), { recursive: true })
  const entry = (id: string, extra: Partial<ClaudeEntry> = {}) => {
    mutateClaude(store, (db) => putEntry(db, {
      schemaVersion: 1, client: "claude", sessionID: id, directory: "/project", title: id,
      lifecycle: "open", terminal: "open", priority: 0, updatedAt: 1, lastActivityAt: null,
      degraded: false, ...extra,
    }))
  }
  const transcript = (id: string, rows: unknown[], source = home, folder = "project") => {
    const path = join(source, "projects", folder, `${id}.jsonl`)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""))
    return path
  }
  const selected = (source?: string) => listClaudeRecoverySessions(store, source).map((row) => row.sessionID)
  return { root, home, store, entry, transcript, selected }
}

const message = (id: string, type = "user") => ({
  type, sessionId: id, uuid: "native-message", isSidechain: false,
  message: { role: type, content: "Private conversation content" },
})

test("unused Claude terminals are excluded from recovery without removing their history", () => fixture((f) => {
  for (const id of ["missing-one", "missing-two", "missing-three", "empty", "metadata"]) f.entry(id)
  f.transcript("empty", [])
  f.transcript("metadata", [
    { type: "file-history-snapshot", snapshot: { messageId: "unused" } },
    { type: "custom-title", sessionId: "metadata", customTitle: "A name alone is not a conversation" },
  ])
  expect(f.selected()).toEqual([])
  expect(listClaudeEntries(f.store)).toHaveLength(5)
  expect(listClaudeEntries(f.store).every((row) => row.terminal === "open")).toBe(true)
}))

test("recorded Claude activity remains recoverable before a native transcript is flushed", () => fixture((f) => {
  for (const lifecycle of ["open", "archived", "stashed"] as const) {
    f.entry(lifecycle, { lifecycle, lastActivityAt: 1 })
  }
  f.entry("closed", { terminal: "closed", lastActivityAt: 2 })
  expect(f.selected()).toEqual(["archived", "open", "stashed"])
}))

test("native principal conversations resumed before new input remain recoverable", () => fixture((f) => {
  f.entry("user")
  f.entry("assistant", { lifecycle: "stashed" })
  f.entry("closed", { terminal: "closed" })
  for (const id of ["user", "assistant", "closed"]) f.transcript(id, [message(id, id === "assistant" ? "assistant" : "user")])
  expect(f.selected()).toEqual(["assistant", "user"])
  expect(listClaudeEntries(f.store).every((row) => row.lastActivityAt === null)).toBe(true)
}))

test("child, foreign and meta messages do not establish a Claude principal conversation", () => fixture((f) => {
  f.entry("root")
  f.transcript("root", [
    message("foreign"), { ...message("root"), isSidechain: true },
    { ...message("root"), isMeta: true },
  ])
  f.transcript("root", [message("root")], f.home, "project/root/subagents")
  expect(f.selected()).toEqual([])
}))

test("saved Claude homes and explicit home overrides work with an external metadata store", () => fixture((f) => {
  const saved = join(f.root, "saved-home"), explicit = join(f.root, "explicit-home")
  f.entry("saved", { recovery: { claudeHome: saved } })
  f.entry("explicit")
  f.transcript("saved", [message("saved")], saved)
  f.transcript("explicit", [message("explicit")], explicit)
  expect(f.selected(explicit)).toEqual(["explicit", "saved"])
}))

test("external transcript symlinks cannot establish a native Claude conversation", () => fixture((f) => {
  f.entry("external")
  const outside = f.transcript("external", [message("external")], join(f.root, "outside"))
  mkdirSync(join(f.home, "projects", "project"))
  symlinkSync(outside, join(f.home, "projects", "project", "external.jsonl"))
  expect(f.selected()).toEqual([])
}))

test("unreadable, changing-format and oversized Claude transcripts remain recoverable", () => fixture((f) => {
  f.entry("malformed")
  const malformed = f.transcript("malformed", [])
  writeFileSync(malformed, '{"type":"user",')
  f.entry("oversized")
  f.transcript("oversized", [{ type: "file-history-snapshot", padding: "x".repeat(300_000) }])
  const inaccessible = join(f.root, "inaccessible")
  mkdirSync(inaccessible)
  writeFileSync(join(inaccessible, "projects"), "not a directory")
  f.entry("unreadable", { recovery: { claudeHome: inaccessible } })
  expect(f.selected()).toEqual(["malformed", "oversized", "unreadable"])
}))

test("the st catalog hides Claude rows that can never be resumed, open or closed", () => fixture((f) => {
  f.entry("never-prompted")
  f.entry("closed-never-prompted", { terminal: "closed" })
  f.entry("empty-transcript"); f.transcript("empty-transcript", [])
  f.entry("recorded", { lastActivityAt: 1 })
  f.entry("closed-recorded", { terminal: "closed", lastActivityAt: 2 })
  f.entry("native"); f.transcript("native", [message("native")])
  expect(listClaudeRootSessions(f.store).map((row) => row.sessionID).sort())
    .toEqual(["closed-recorded", "native", "recorded"])
  expect(listClaudeEntries(f.store)).toHaveLength(6)
}))

test("the st catalog shows a /rename that no hook reported", () => fixture((f) => {
  const title = (id: string, customTitle: string) => ({ type: "custom-title", sessionId: id, customTitle })
  f.entry("renamed", { title: "Old title", titleSource: "ai", lastActivityAt: 1 })
  f.transcript("renamed", [message("renamed"), title("renamed", "First"), title("renamed", "New title")])
  f.entry("foreign", { title: "Kept", titleSource: "ai", lastActivityAt: 1 })
  f.transcript("foreign", [message("foreign"), title("other-session", "Not mine")])
  f.entry("ai-only", { title: "Tracked", titleSource: "custom", lastActivityAt: 1 })
  f.transcript("ai-only", [message("ai-only"), { type: "ai-title", sessionId: "ai-only", aiTitle: "Generated" }])
  f.entry("no-transcript", { title: "Stored", lastActivityAt: 1 })
  const rows = Object.fromEntries(listClaudeRootSessions(f.store).map((row) => [row.sessionID, row]))
  expect([rows.renamed!.title, rows.renamed!.titleSource]).toEqual(["New title", "custom"])
  expect(rows.foreign!.title).toBe("Kept")
  expect([rows["ai-only"]!.title, rows["ai-only"]!.titleSource]).toEqual(["Tracked", "custom"])
  expect(rows["no-transcript"]!.title).toBe("Stored")
  expect(listClaudeEntries(f.store).find((row) => row.sessionID === "renamed")!.title).toBe("Old title")
}))
