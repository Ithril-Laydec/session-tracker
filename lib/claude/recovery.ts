import { listClaudeEntries } from "./store"
export { saveClaudeRecoveryInfoResult } from "./store"
export function listClaudeRecoverySessions(path: string) {
  return listClaudeEntries(path)
    .filter((row) => row.terminal === "open")
    .map((row) => ({
      client: "claude" as const,
      sessionID: row.sessionID,
      title: row.title,
      directory: row.directory,
      recovery: row.recovery,
    }))
}
export const readClaudeRecoverySessions = listClaudeRecoverySessions
