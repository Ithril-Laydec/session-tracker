import { listClaudeEntries } from "./claude/store"
import { defaultClaudeStorePath } from "./claude/paths"
import { Database } from "bun:sqlite"
import { resolve } from "node:path"
import { clientOf, sessionKey } from "./client"
import { defaultCodexDatabasePath } from "./codex/paths"
import { readCodexState } from "./codex/store"
import { parseSnapshot, type SnapshotFile } from "./desktop"
import { readStoredState, record, type StoredTrackerState } from "./model"

interface StoredStateSources {
  claudeStorePath?: string
  codexDatabasePath?: string
  readCodexState?: typeof readCodexState
}

/** Native organization wins; failure in one client never clears the other client's activity. */
export function applyStoredStates(databasePath: string, files: readonly SnapshotFile[], sources: StoredStateSources = {}): SnapshotFile[] {
  const snapshots = files.flatMap((file) => {
    const snapshot = parseSnapshot(file.content)
    return snapshot ? [{ file, snapshot }] : []
  })
  if (!snapshots.length) return []
  let database: Database | undefined
  let opencodeFailure: string | undefined
  let select: ReturnType<Database["query"]> | undefined
  if (snapshots.some(({ snapshot }) => clientOf(snapshot.observation) === "opencode")) {
    try {
      database = new Database(databasePath, { readonly: true, strict: true })
      select = database.query("SELECT id, directory, title, metadata FROM session WHERE id=? AND parent_id IS NULL")
    } catch (error) { opencodeFailure = error instanceof Error ? error.message : String(error) }
  }
  let codexDatabasePath = sources.codexDatabasePath
  let codexFailure: string | undefined
  if (!codexDatabasePath && snapshots.some(({ snapshot }) => clientOf(snapshot.observation) === "codex")) {
    try { codexDatabasePath = defaultCodexDatabasePath() }
    catch (error) { codexFailure = error instanceof Error ? error.message : String(error) }
  }
  const states = new Map<string, { state?: StoredTrackerState; error?: string }>()
  try {
    return snapshots.flatMap(({ file, snapshot }) => {
      const client = clientOf(snapshot.observation)
      // This reader represents one configured home. Never join a different native catalog by ID.
      if (client === "codex" && snapshot.codexDatabasePath && codexDatabasePath && resolve(snapshot.codexDatabasePath) !== resolve(codexDatabasePath)) return []
      if (client === "claude" && snapshot.claudeStorePath && resolve(snapshot.claudeStorePath) !== resolve(sources.claudeStorePath ?? defaultClaudeStorePath())) return []
      const key = sessionKey(snapshot.observation)
      if (!states.has(key)) {
        let state: StoredTrackerState | undefined
        let failure = client === "opencode" ? opencodeFailure : client === "codex" ? codexFailure : undefined
        if (!failure) {
          try {
            if (client === "claude") { const entry=listClaudeEntries(sources.claudeStorePath ?? defaultClaudeStorePath()).find(row=>row.sessionID===snapshot.observation.sessionID); if(entry?.terminal)state={...entry,schemaVersion:1,terminal:entry.terminal} }
            else if (client === "codex") state = (sources.readCodexState ?? readCodexState)(codexDatabasePath!, snapshot.observation.sessionID)
            else {
              const row = select!.get(snapshot.observation.sessionID) as {
                id: string; directory: string; title: string; metadata: string | null
              } | null
              // Malformed or missing tracker metadata cannot authorize a visible open terminal.
              try {
                const metadata: unknown = row?.metadata ? JSON.parse(row.metadata) : undefined
                if (row && (metadata === undefined || record(metadata))) state = readStoredState({ ...row, metadata })
              } catch { /* Invalid stored metadata is not a database outage. */ }
            }
          } catch (error) { failure = error instanceof Error ? error.message : String(error) }
        }
        states.set(key, { state, error: failure })
      }
      const { state, error } = states.get(key)!
      if (error) return [{ ...file, content: { ...snapshot, observation: {
        ...snapshot.observation, activity: null, error: `${client} metadata unavailable: ${error}`,
      } } }]
      if (!state?.terminal) return []
      return [{ ...file, content: { ...snapshot, observation: {
        ...snapshot.observation, lifecycle: state.lifecycle, terminal: state.terminal,
      } } }]
    })
  } finally { database?.close() }
}
