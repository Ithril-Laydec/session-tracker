import { homedir } from "node:os"
import { join } from "node:path"
export function claudeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude")
}
export function defaultClaudeStorePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.CLAUDE_TRACKER_STORE ?? join(claudeHome(env), "session-tracker.sqlite")
  )
}
