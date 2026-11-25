import { readdirSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import { listClaudeEntries, type ClaudeEntry } from "./store"
import { readClaudeTranscriptTitleSync } from "./transcript-title"
import { claudeConversationExists } from "./visibility"

/** Rows st may show: only conversations Claude can still resume. */
export function listClaudeRootSessions(path: string, home = dirname(path)) {
  const transcript = transcriptFinder(home)
  return listClaudeEntries(path).filter(claudeConversationExists(home)).map((entry) => {
    // /rename runs no hook, so the stored title can lag behind Claude's own.
    const file = transcript(entry)
    const native = file ? readClaudeTranscriptTitleSync(file, entry.sessionID) : undefined
    return native?.source === "custom" && native.title !== entry.title
      ? { ...entry, title: native.title, titleSource: "custom" as const }
      : entry
  })
}

/** Locate a principal transcript, never a subagent's or one behind an external symlink. */
function transcriptFinder(defaultHome: string) {
  const homes = new Map<string, { root: string; folders: string[] } | null>()
  return (entry: ClaudeEntry): string | undefined => {
    const home = entry.recovery?.claudeHome ?? defaultHome
    if (!isAbsolute(home) || !/^[a-zA-Z0-9_-]+$/.test(entry.sessionID)) return
    if (!homes.has(home)) {
      try {
        const root = realpathSync(join(home, "projects"))
        const folders = readdirSync(root, { withFileTypes: true })
          .filter((item) => item.isDirectory() || item.isSymbolicLink()).map((item) => item.name)
        homes.set(home, { root, folders })
      } catch { homes.set(home, null) }
    }
    const catalog = homes.get(home)
    if (!catalog) return
    for (const folder of catalog.folders) {
      let file: string
      try { file = realpathSync(join(catalog.root, folder, `${entry.sessionID}.jsonl`)) } catch { continue }
      const parts = relative(catalog.root, file).split(/[\\/]/)
      if (parts.length === 2 && parts[0] !== ".." && parts[1] === `${entry.sessionID}.jsonl`) return file
    }
  }
}
