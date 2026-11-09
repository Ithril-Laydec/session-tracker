import { listClaudeEntries } from "./store"
import { dirname } from "node:path"
import { claudeRecoveryEligibility } from "./visibility"
export { saveClaudeRecoveryInfoResult } from "./store"
export function listClaudeRecoverySessions(path: string, home = dirname(path)) {
  return listClaudeEntries(path)
    .filter(claudeRecoveryEligibility(home))
    .map((row) => ({
      client: "claude" as const,
      sessionID: row.sessionID,
      title: row.title,
      directory: row.directory,
      recovery: row.recovery,
    }))
}
export const readClaudeRecoverySessions = listClaudeRecoverySessions
