import type { RootCatalogRow } from "../catalog"
import { Database } from "bun:sqlite"
import { decodeCodexJournal, readCodexRecords } from "./store"

export function listCodexRootSessions(databasePath: string): Array<RootCatalogRow & { client: "codex" }> {
  return catalogRows(databasePath)
}

export function getCodexRootSession(databasePath: string, sessionID: string): (RootCatalogRow & { client: "codex" }) | undefined {
  return catalogRows(databasePath, sessionID)[0]
}

/** Hook session_id names the session tree. Match its transcript to avoid attributing child tools to the root. */
export function resolveCodexHookThread(databasePath: string, sessionID: string, transcriptPath?: string): string | undefined {
  if (!transcriptPath) return
  const db = new Database(databasePath, { readonly: true, strict: true })
  try {
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(threads)").all().map((row) => row.name))
    if (!columns.has("id") || !columns.has("rollout_path")) throw new Error("Esquema de transcripciones Codex no compatible")
    // Do not read paths supplied by hook payloads or infer identity from filenames/cwd.
    if (!db.query("SELECT 1 FROM threads WHERE id=? AND rollout_path=?").get(sessionID, transcriptPath)) return
  } finally { db.close() }
  return getCodexRootSession(databasePath, sessionID)?.sessionID
}

function catalogRows(databasePath: string, sessionID?: string): Array<RootCatalogRow & { client: "codex" }> {
  return readCodexRecords(databasePath, sessionID).map((row) => {
    const fallback: RootCatalogRow & { client: "codex" } = {
      client: "codex", sessionID: row.id, directory: row.directory, title: row.title,
      updatedAt: row.updatedAt, lastActivityAt: row.lastActivityAt,
      lifecycle: row.archived ? "archived" : "open", schemaVersion: null,
      terminal: null, priority: 0, degraded: false,
      ...(row.localProvider ? { localProvider: row.localProvider, ...(row.localModel ? { localModel: row.localModel } : {}) } : {}),
    }
    try {
      const entry = decodeCodexJournal(row.id, row.attachments)
      return entry ? { ...fallback, ...entry.state, terminal: entry.state.terminal ?? null, priority: entry.state.priority ?? 0 } : fallback
    } catch { return { ...fallback, degraded: true } }
  })
}

export function readCodexLastActivities(databasePath: string, sessionIDs: readonly string[]): Record<string, number | null> {
  const wanted = new Set(sessionIDs)
  const result: Record<string, number | null> = Object.fromEntries(sessionIDs.map((id) => [id, null]))
  if (!wanted.size) return result
  for (const row of readCodexRecords(databasePath)) if (wanted.has(row.id)) result[row.id] = row.lastActivityAt
  return result
}
