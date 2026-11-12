import {
  assertPriorityUpdates,
  priorityUpdateMatches,
  priorityUpdatePatch,
  type PriorityUpdate,
} from "../priority-updates"
import { nextLifecycle } from "../lifecycle"
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { RootCatalogRow } from "../catalog"
import type { RecoveryInfo, RecoverySaveResult } from "../recovery"
import { readStoredState, METADATA_KEY, type Lifecycle } from "../model"
export interface ClaudeEntry extends RootCatalogRow {
  client: "claude"
  /** Origin of a native Claude title; a custom title is never downgraded to an AI one. */
  titleSource?: "custom" | "ai"
  /** Claude job id while the conversation was last seen running in the background. */
  backgroundJob?: string
  /**
   * Where Claude placed a background fork when that differs from its source's
   * directory. The row stays under the source's directory while Claude still
   * reports this one, and follows Claude again after the first real change.
   */
  forkStartDirectory?: string
  recovery?: RecoveryInfo
}
export function mutateClaude<T>(path: string, action: (db: Database) => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path, { create: true, strict: true })
  chmodSync(path, 0o600)
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS tracker (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
    )
    return db.transaction(() => action(db)).immediate()
  } finally {
    db.close()
  }
}
export function getEntry(db: Database, id: string): ClaudeEntry | undefined {
  const row = db
    .query<{ data: string }, [string]>("SELECT data FROM tracker WHERE id=?")
    .get(id)
  if (!row) return
  const entry = JSON.parse(row.data) as ClaudeEntry
  if (
    entry.schemaVersion !== 1 ||
    entry.client !== "claude" ||
    entry.sessionID !== id ||
    typeof entry.directory !== "string" ||
    !entry.directory.startsWith("/") ||
    typeof entry.title !== "string" ||
    !Number.isFinite(entry.updatedAt) ||
    !(entry.lastActivityAt === null || Number.isFinite(entry.lastActivityAt))
  )
    throw new Error("Invalid Claude tracker metadata")
  readStoredState({
    id,
    directory: entry.directory,
    title: entry.title,
    metadata: { [METADATA_KEY]: entry },
  })
  if (entry.terminal !== "open" && entry.terminal !== "closed")
    throw new Error("Invalid Claude terminal intent")
  return entry
}
export function putEntry(db: Database, entry: ClaudeEntry) {
  db.query(
    "INSERT INTO tracker(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
  ).run(entry.sessionID, JSON.stringify(entry))
}
export function listClaudeEntries(path: string): ClaudeEntry[] {
  if (!existsSync(path)) return []
  const db = new Database(path, { readonly: true, strict: true })
  try {
    return db
      .query<{ id: string }, []>("SELECT id FROM tracker ORDER BY id")
      .all()
      .map((row) => getEntry(db, row.id)!)
  } finally {
    db.close()
  }
}
export function cycleClaudeLifecycle(path: string, id: string): Lifecycle {
  return mutateClaude(path, (db) => {
    const entry = getEntry(db, id)
    if (!entry) throw new Error("La conversación Claude ya no existe")
    const lifecycle = nextLifecycle(entry.lifecycle)
    putEntry(db, { ...entry, lifecycle })
    return lifecycle
  })
}
export function setClaudePriorities(
  path: string,
  updates: readonly PriorityUpdate[],
) {
  assertPriorityUpdates(updates)
  if (!updates.length) return
  mutateClaude(path, (db) => {
    for (const update of updates) {
      const entry = getEntry(db, update.sessionID)
      if (!entry) throw new Error("La conversación Claude ya no existe")
      if (!priorityUpdateMatches(entry, update))
        throw new Error("Las prioridades cambiaron fuera de st")
      putEntry(db, { ...entry, ...priorityUpdatePatch(update) })
    }
  })
}
export function saveClaudeRecoveryInfoResult(
  path: string,
  id: string,
  info: RecoveryInfo,
): RecoverySaveResult {
  return mutateClaude(path, (db) => {
    const entry = getEntry(db, id)
    if (!entry) return "untracked"
    const recovery = { ...entry.recovery, ...info }
    if (JSON.stringify(recovery) === JSON.stringify(entry.recovery))
      return "unchanged"
    putEntry(db, { ...entry, recovery })
    return "changed"
  })
}
