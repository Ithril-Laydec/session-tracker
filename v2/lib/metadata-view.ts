import { Database } from "bun:sqlite"
import { parseSnapshot, type SnapshotFile } from "./desktop"
import { readStoredState, record } from "./model"

/** Live activity comes from the process; organization and terminal intent always come from SQLite. */
export function applyStoredStates(databasePath: string, files: readonly SnapshotFile[]): SnapshotFile[] {
  const snapshots = files.flatMap((file) => {
    const snapshot = parseSnapshot(file.content)
    return snapshot ? [{ file, snapshot }] : []
  })
  if (!snapshots.length) return []
  const database = new Database(databasePath, { readonly: true, strict: true })
  try {
    const select = database.query<{
      id: string; directory: string; title: string; metadata: string | null
    }, [string]>("SELECT id, directory, title, metadata FROM session WHERE id=? AND parent_id IS NULL")
    const states = new Map<string, ReturnType<typeof readStoredState>>()
    return snapshots.flatMap(({ file, snapshot }) => {
      const id = snapshot.observation.sessionID
      if (!states.has(id)) {
        const row = select.get(id)
        let state: ReturnType<typeof readStoredState>
        try {
          const metadata: unknown = row?.metadata ? JSON.parse(row.metadata) : undefined
          if (row && (metadata === undefined || record(metadata))) {
            state = readStoredState({ ...row, metadata })
          }
        } catch { /* Invalid metadata cannot authorize a visible open terminal. */ }
        states.set(id, state)
      }
      const state = states.get(id)
      if (!state?.terminal) return []
      return [{ ...file, content: { ...snapshot, observation: {
        ...snapshot.observation, lifecycle: state.lifecycle, terminal: state.terminal,
      } } }]
    })
  } finally { database.close() }
}
