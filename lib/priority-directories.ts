import { resolve } from "node:path"
import { clientOf, sessionKey } from "./client"
import { normalizeSearch, type ListingRow } from "./listing"

export interface PriorityDirectory {
  directory: string
  priority: number
  sessions: ListingRow[]
}

/** Terminal intent includes conversations retained after an outage, regardless of lifecycle. */
export function priorityDirectoryRows(rows: readonly ListingRow[], search = ""): PriorityDirectory[] {
  const groups = new Map<string, PriorityDirectory>()
  for (const row of rows) {
    if (row.terminal !== "open") continue
    const directory = resolve(row.directory)
    let group = groups.get(directory)
    if (!group) { group = { directory, priority: row.priority, sessions: [] }; groups.set(directory, group) }
    group.sessions.push(row)
  }
  const terms = normalizeSearch(search.trim()).split(/\s+/).filter(Boolean)
  return [...groups.values()].filter((group) => {
    const text = normalizeSearch(group.sessions.map((row) => `${row.title}\n${row.sessionID}\n${row.directory}\n${clientOf(row)}`).join("\n"))
    return terms.every((term) => text.includes(term))
  }).sort((left, right) => right.priority - left.priority || left.directory.localeCompare(right.directory))
    .map((group) => ({ ...group, sessions: [...group.sessions].sort((left, right) => sessionKey(left).localeCompare(sessionKey(right))) }))
}
