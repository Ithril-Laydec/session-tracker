// Public TUI command events carry the server hook's signal without persisting
// markers in messages (which OpenCode may copy during compaction).
const PREFIX = "session-tracker.user-message:"

export function interactionCommand(sessionID: string): string {
  return PREFIX + sessionID
}

export function interactionSession(command: string): string | undefined {
  if (!command.startsWith(PREFIX)) return
  const sessionID = command.slice(PREFIX.length)
  if (sessionID && !/[\s\x00-\x1f]/.test(sessionID)) return sessionID
}
