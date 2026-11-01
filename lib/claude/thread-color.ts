import { stableThreadColor } from "../thread-color"

/** Tracker-defined identity colors using the same stable accent assignment as Codex. */
export function claudeThreadColor(sessionID: string): string | undefined {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionID)) return
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionID)
  return stableThreadColor(uuid ? sessionID.toLowerCase() : sessionID)
}
