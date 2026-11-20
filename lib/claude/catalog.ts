import { dirname } from "node:path"
import { listClaudeEntries } from "./store"
import { claudeConversationExists } from "./visibility"

/** Rows st may show: only conversations Claude can still resume. */
export function listClaudeRootSessions(path: string, home = dirname(path)) {
  return listClaudeEntries(path).filter(claudeConversationExists(home))
}
