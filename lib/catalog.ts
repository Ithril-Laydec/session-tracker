import { Database } from "bun:sqlite"
import type { Client } from "./client"
import { METADATA_KEY, readStoredState, record, type SourceSession, type TrackerState } from "./model"

export interface CatalogRow extends TrackerState { client?: Client; directory: string; title: string; updatedAt: number }

export interface RootCatalogRow extends Omit<CatalogRow, "schemaVersion" | "terminal" | "priority"> {
  schemaVersion: 1 | null
  /** A conversation without its own valid tracker metadata has no recorded terminal intent. */
  terminal: TrackerState["terminal"] | null
  priority: number
  lastActivityAt: number | null
  degraded: boolean
  localProvider?: "ollama" | "lmstudio"
  localModel?: string
}

/** Conversation activity comes from message/part timestamps, never metadata edits. */
function readActivityBatch(database: Database, sessionIDs: readonly string[]): Map<string, number> {
  if (!sessionIDs.length) return new Map()
  const columns = (table: string) => new Set(database.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name))
  const messageColumns = columns("message"), partColumns = columns("part")
  if (!["id", "session_id", "time_created", "data"].every((name) => messageColumns.has(name))) return new Map()
  const hasParts = ["session_id", "message_id", "data"].every((name) => partColumns.has(name))
  // CROSS JOIN fixes the loop order: selected messages drive indexed part lookups.
  // With an ordinary JOIN, SQLite can scan the entire part table when this CTE is materialized.
  const parts = hasParts ? `
    SELECT p.session_id,
      CASE WHEN typeof(p.data) = 'text' AND json_valid(p.data)
        THEN json_extract(p.data, '$.type', '$.state.status', '$.time.start', '$.time.end',
          '$.state.time.start', '$.state.time.end') ELSE '[]' END AS meta
    FROM messages m CROSS JOIN part p
    WHERE p.message_id = m.id AND p.session_id = m.session_id
      AND json_extract(m.meta, '$[0]') = 'assistant'` : "SELECT NULL AS session_id, '[]' AS meta WHERE 0"
  const rows = database.query<{ session_id: string; activity: number }, string[]>(`
    WITH messages AS MATERIALIZED (
      SELECT m.id, m.session_id, m.time_created,
        CASE WHEN typeof(m.data) = 'text' AND json_valid(m.data)
          THEN json_extract(m.data, '$.role', '$.time.completed') ELSE '[]' END AS meta
      FROM message m JOIN session s ON s.id = m.session_id WHERE s.parent_id IS NULL
        AND m.session_id IN (${sessionIDs.map(() => "?").join(",")})
    ), parts AS MATERIALIZED (${parts}), candidates(session_id, value, kind) AS (
      SELECT session_id, time_created, typeof(time_created) FROM messages
      WHERE json_extract(meta, '$[0]') IN ('user','assistant')
      UNION ALL
      SELECT m.session_id, t.value, t.type FROM messages m, json_each(m.meta) t
      WHERE json_extract(m.meta, '$[0]') = 'assistant' AND t.key = 1
      UNION ALL
      SELECT p.session_id, t.value, t.type FROM parts p, json_each(p.meta) t
      WHERE (json_extract(p.meta, '$[0]') IN ('text','reasoning') AND t.key IN (2,3))
        OR (json_extract(p.meta, '$[0]') = 'tool'
          AND ((t.key = 4 AND json_extract(p.meta, '$[1]') IN ('running','completed','error'))
            OR (t.key = 5 AND json_extract(p.meta, '$[1]') IN ('completed','error'))))
    ) SELECT session_id, MAX(value) AS activity FROM candidates
      WHERE kind = 'integer' AND typeof(value) = 'integer' AND value BETWEEN 0 AND 8640000000000000
      GROUP BY session_id
  `).all(...sessionIDs)
  return new Map(rows.map((row) => [row.session_id, row.activity]))
}

/** Expensive payload projection is opt-in and bounded to visible root IDs by the selector. */
export function readLastActivities(databasePath: string, sessionIDs: readonly string[]): Record<string, number | null> {
  const ids = [...new Set(sessionIDs)]
  const result: Record<string, number | null> = Object.fromEntries(ids.map((id) => [id, null]))
  if (!ids.length) return result
  const database = new Database(databasePath, { readonly: true, strict: true })
  try {
    database.exec("BEGIN")
    for (let offset = 0; offset < ids.length; offset += 64) {
      for (const [id, activity] of readActivityBatch(database, ids.slice(offset, offset + 64))) result[id] = activity
    }
    return result
  } finally { database.close() }
}

/** The selector lists every native root, including conversations created before the tracker. */
export function listRootSessions(databasePath: string): RootCatalogRow[] {
  const database = new Database(databasePath, { readonly: true, strict: true })
  try {
    const rows = database.query<{ id: string; directory: string; title: string; metadata: string | null; time_archived: number | null; time_updated: number }, []>(
      "SELECT id, directory, title, metadata, time_archived, time_updated FROM session WHERE parent_id IS NULL ORDER BY id",
    ).all()
    return rows.map((row) => {
      const fallback: RootCatalogRow = {
        sessionID: row.id, title: row.title, directory: row.directory, updatedAt: row.time_updated,
        lifecycle: row.time_archived === null ? "open" : "archived",
        schemaVersion: null, terminal: null, priority: 0, lastActivityAt: null, degraded: false,
      }
      if (row.metadata === null) return fallback
      try {
        const metadata: unknown = JSON.parse(row.metadata)
        if (!record(metadata)) throw new Error("Invalid session metadata")
        const raw = metadata[METADATA_KEY]
        if (raw === undefined) return fallback
        const state = readStoredState({ id: row.id, directory: row.directory, title: row.title, metadata })
        return state ? { ...fallback, ...state, terminal: state.terminal ?? null, priority: state.priority ?? 0 } : fallback
      } catch {
        // One damaged or newer metadata record must not hide the native conversation list.
        return { ...fallback, degraded: true }
      }
    })
  } finally { database.close() }
}

/** Offline recovery needs no running OpenCode instance. This reader never creates or updates a DB. */
export function listTrackedSessions(databasePath: string): CatalogRow[] {
  const database = new Database(databasePath, { readonly: true, strict: true })
  try {
    const rows = database.query<{ id: string; directory: string; title: string; metadata: string; time_archived: number | null; time_updated: number }, []>(
      "SELECT id, directory, title, metadata, time_archived, time_updated FROM session WHERE parent_id IS NULL AND metadata IS NOT NULL ORDER BY id",
    ).all()
    return rows.flatMap((row) => {
      const metadata: unknown = JSON.parse(row.metadata)
      if (!record(metadata) || metadata[METADATA_KEY] === undefined) return []
      const raw = metadata[METADATA_KEY]
      if (record(raw) && typeof raw.sessionID === "string" && raw.sessionID !== row.id) return []
      const session: SourceSession = {
        id: row.id, directory: row.directory, title: row.title, metadata,
        time: row.time_archived === null ? {} : { archived: row.time_archived },
      }
      const state = readStoredState(session)
      if (!state?.terminal) return []
      return [{ ...state, terminal: state.terminal, title: row.title, directory: row.directory, updatedAt: row.time_updated }]
    })
  } finally { database.close() }
}
