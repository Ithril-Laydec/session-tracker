import { Database } from "bun:sqlite"
import { readdirSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"

function hasColumns(db: Database, table: string, required: readonly string[]): boolean {
  const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name))
  return required.every((column) => columns.has(column))
}

/**
 * Presentation only: never remove these IDs from identity, mutations or recovery.
 * Native thread metadata alone cannot distinguish an unused session from one
 * containing only user shell commands. The paginated history index can, once
 * its projection has consumed the entire rollout. We inspect no message bodies
 * or transcript contents, and uncertainty always leaves the session visible.
 */
export function readCodexEmptySessionIDs(databasePath: string): Set<string> {
  try {
    const path = realpathSync(databasePath)
    const db = new Database(path, { readonly: true, strict: true })
    let candidates: Array<{ id: string; rollout_path: string }>
    try {
      db.exec("PRAGMA busy_timeout=2000; BEGIN")
      if (!hasColumns(db, "threads", ["id", "title", "name", "first_user_message", "preview",
        "tokens_used", "history_mode", "rollout_path"])) return new Set()
      // has_user_event remains zero for real chats in Codex 0.160; do not use it.
      candidates = db.query<{ id: string; rollout_path: string }, []>(`
        SELECT id, rollout_path FROM threads
        WHERE trim(title)='' AND (name IS NULL OR trim(name)='')
          AND trim(first_user_message)='' AND trim(preview)='' AND tokens_used=0
          AND history_mode='paginated'
      `).all()
    } finally { db.close() }
    if (!candidates.length) return new Set()

    // Do not consult a stale v1 index if Codex has migrated to a newer store.
    const directory = dirname(path)
    const versions = readdirSync(directory).flatMap((name) => {
      const match = /^thread_history_(\d+)\.sqlite$/.exec(name)
      return match ? [Number(match[1])] : []
    })
    if (Math.max(...versions) !== 1) return new Set()
    const history = new Database(join(directory, "thread_history_1.sqlite"), { readonly: true, strict: true })
    try {
      history.exec("PRAGMA busy_timeout=2000; BEGIN")
      if (!hasColumns(history, "thread_items", ["thread_id"])
        || !hasColumns(history, "thread_realtime_items", ["thread_id"])
        || !hasColumns(history, "thread_history_projection_state", ["thread_id", "next_rollout_byte_offset"])) return new Set()
      const emptyProjection = history.query<{ offset: number }, [string]>(`
        SELECT next_rollout_byte_offset AS offset FROM thread_history_projection_state p
        WHERE p.thread_id=?
          AND NOT EXISTS (SELECT 1 FROM thread_items i WHERE i.thread_id=p.thread_id)
          AND NOT EXISTS (SELECT 1 FROM thread_realtime_items i WHERE i.thread_id=p.thread_id)
      `)
      const empty = new Set<string>()
      for (const candidate of candidates) {
        const projection = emptyProjection.get(candidate.id)
        if (!projection || !Number.isSafeInteger(projection.offset) || projection.offset < 0
          || typeof candidate.rollout_path !== "string" || !isAbsolute(candidate.rollout_path)) continue
        try {
          const file = statSync(candidate.rollout_path)
          // A lagging projection, truncated file, missing file or unknown format
          // cannot prove that a conversation is empty.
          if (file.isFile() && file.size === projection.offset) empty.add(candidate.id)
        } catch { /* Keep an unreadable/missing rollout visible. */ }
      }
      return empty
    } finally { history.close() }
  } catch { return new Set() }
}
