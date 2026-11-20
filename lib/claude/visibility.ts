import { closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { record } from "../model"
import type { ClaudeEntry } from "./store"

type ConversationEvidence = "present" | "empty" | "unknown"
const PROBE_BYTES = 256 * 1024

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT"
}

/** Inspect native message envelopes only; never return or persist their bodies. */
function probeTranscript(path: string, sessionID: string): ConversationEvidence {
  let file: number
  try { file = openSync(path, "r") }
  catch (error) { return missing(error) ? "empty" : "unknown" }
  try {
    const before = fstatSync(file)
    if (!before.isFile()) return "unknown"
    const buffer = Buffer.alloc(Math.min(before.size, PROBE_BYTES))
    const count = readSync(file, buffer, 0, buffer.length, 0)
    let text = buffer.subarray(0, count).toString("utf8")
    const truncated = count < before.size
    if (truncated) text = text.slice(0, Math.max(0, text.lastIndexOf("\n")))
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      let row: unknown
      try { row = JSON.parse(line) } catch { return "unknown" }
      if (!record(row)) return "unknown"
      if (row.sessionId === sessionID && row.isSidechain !== true && row.isMeta !== true
          && (row.type === "user" || row.type === "assistant") && record(row.message)) return "present"
    }
    const after = fstatSync(file)
    return truncated || before.size !== after.size || before.mtimeMs !== after.mtimeMs ? "unknown" : "empty"
  } catch { return "unknown" }
  finally { closeSync(file) }
}

/**
 * Whether `claude --resume` can find this conversation: hooks saw activity or a
 * native transcript with messages exists. A session opened and closed without a
 * prompt never gets a transcript, so it is neither listed nor recoverable. The
 * tracker row itself is kept; uncertain reads stay visible.
 * Recovery additionally requires open terminal intent.
 * Activity already observed by hooks is enough, including a crash before the
 * transcript flush. Older resumed conversations can instead prove their content
 * through a native principal transcript; uncertain reads remain recoverable.
 */
export function claudeConversationExists(defaultHome: string) {
  const homes = new Map<string, { root: string; folders: string[] } | ConversationEvidence>()
  function nativeEvidence(home: string, sessionID: string): ConversationEvidence {
    if (!isAbsolute(home) || !/^[a-zA-Z0-9_-]+$/.test(sessionID)) return "unknown"
    let catalog = homes.get(home)
    if (!catalog) {
      try {
        const root = realpathSync(join(home, "projects"))
        const folders = readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name)
        catalog = { root, folders }
      } catch (error) { catalog = missing(error) ? "empty" : "unknown" }
      homes.set(home, catalog)
    }
    if (typeof catalog === "string") return catalog
    let evidence: ConversationEvidence = "empty"
    for (const folder of catalog.folders) {
      let path: string
      try { path = realpathSync(join(catalog.root, folder, `${sessionID}.jsonl`)) }
      catch (error) { if (!missing(error)) evidence = "unknown"; continue }
      const parts = relative(catalog.root, path).split(/[\\/]/)
      // As in principalTranscript, neither subagents nor external symlinks
      // can establish content for the principal conversation.
      if (parts.length !== 2 || parts[0] === ".." || parts[1] !== `${sessionID}.jsonl`) continue
      const result = probeTranscript(path, sessionID)
      if (result === "present") return result
      if (result === "unknown") evidence = result
    }
    return evidence
  }
  return (entry: ClaudeEntry): boolean => {
    if (entry.lastActivityAt !== null) return true
    return nativeEvidence(entry.recovery?.claudeHome ?? defaultHome, entry.sessionID) !== "empty"
  }
}

export function claudeRecoveryEligibility(defaultHome: string) {
  const exists = claudeConversationExists(defaultHome)
  return (entry: ClaudeEntry): boolean => entry.terminal === "open" && exists(entry)
}
