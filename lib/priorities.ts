import { setClaudePriorities } from "./claude/store"
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { setPriorities, type PriorityUpdate } from "./actions"
import { clientOf, sessionKey, type Client } from "./client"
import { setCodexPriorities } from "./codex/store"
import { withFileLock } from "./file-lock"
import type { ListingRow } from "./listing"
import { planPriorityMove } from "./priority-order"
import { isDirectoryPriority, normalizePriorityDirectory, projectDirectoryPriorities } from "./directory-priority"

interface IntentUpdate extends PriorityUpdate { client: Client; databasePath: string }
interface PriorityIntent { schemaVersion: 1 | 2; updates: IntentUpdate[] }
export interface PriorityPaths { databasePath: string; codexDatabasePath?: string; claudeStorePath?: string; journalPath: string }
type Apply = (updates: readonly IntentUpdate[]) => Promise<void>

/** An explicit database override keeps fixtures and alternate catalogs isolated. */
export function priorityJournalPath(databaseOverride?: string, env = process.env): string {
  return databaseOverride ? join(dirname(databaseOverride), ".session-tracker-priority-intent.json")
    : join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local/state"), "session-tracker/priority-intent.json")
}

function readIntent(path: string): PriorityIntent | undefined {
  let text: string
  try { text = readFileSync(path, "utf8") }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error }
  const intent = JSON.parse(text) as PriorityIntent
  if (![1, 2].includes(intent?.schemaVersion) || !Array.isArray(intent.updates) || intent.updates.some((entry) =>
    !entry || !["opencode", "codex", "claude"].includes(entry.client) || typeof entry.databasePath !== "string" || !isAbsolute(entry.databasePath)
    || typeof entry.sessionID !== "string" || !entry.sessionID || !Number.isSafeInteger(entry.priority) || entry.priority < 0
    || !Number.isSafeInteger(entry.expectedPriority) || entry.expectedPriority! < 0
    || (intent.schemaVersion === 2 && (!isDirectoryPriority(entry.directoryPriority)
      || entry.priority !== entry.directoryPriority.value
      || (entry.expectedDirectoryPriority !== null && !isDirectoryPriority(entry.expectedDirectoryPriority)))))) {
    throw new Error("La intención de prioridades guardada no es válida")
  }
  return intent
}

function syncDirectory(path: string) {
  const fd = openSync(dirname(path), "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function saveIntent(path: string, updates: IntentUpdate[]) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  const fd = openSync(temporary, "wx", 0o600)
  // Older selectors must reject this intent, rather than replaying just its numeric fields.
  try { writeFileSync(fd, JSON.stringify({ schemaVersion: 2, updates } satisfies PriorityIntent) + "\n"); fsyncSync(fd) }
  finally { closeSync(fd) }
  try { renameSync(temporary, path); syncDirectory(path) }
  finally { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error } }
}

const apply: Apply = async (updates) => {
  const batches = new Map<string, IntentUpdate[]>()
  for (const entry of updates) {
    const key = JSON.stringify([entry.client, entry.databasePath])
    const batch = batches.get(key) ?? []
    batch.push(entry); batches.set(key, batch)
  }
  for (const batch of batches.values()) {
    const { client, databasePath } = batch[0]!
    if (client === "claude") setClaudePriorities(databasePath,batch)
    else if (client === "codex") await setCodexPriorities(databasePath, batch)
    else setPriorities(databasePath, batch)
  }
}

async function replay(path: string, write: Apply) {
  const intent = readIntent(path)
  if (!intent) return
  await write(intent.updates)
  unlinkSync(path)
  syncDirectory(path)
}

/** Recovery is explicit: noninteractive list/json consumers remain read-only. */
export async function recoverPriorityIntent(journalPath: string, write: Apply = apply): Promise<void> {
  if (!readIntent(journalPath)) return
  await withFileLock(`${journalPath}.lock`, () => replay(journalPath, write))
}

/** Even during a crash/replay, readers display the complete intended order without writes. */
export function projectPriorityIntent(rows: ListingRow[], paths: PriorityPaths): ListingRow[] {
  const updates = (readIntent(paths.journalPath)?.updates ?? [])
    .filter((entry) => entry.databasePath === (entry.client === "claude" ? paths.claudeStorePath : entry.client === "codex" ? paths.codexDatabasePath : paths.databasePath))
  const pending = new Map(updates.map((entry) => [sessionKey(entry), entry]))
  const overlaid = rows.map((row) => {
    const update = pending.get(sessionKey(row))
    return update ? { ...row, priority: update.priority,
      ...(update.directoryPriority ? { directoryPriority: update.directoryPriority } : {}) } : row
  })
  // Pending directory values apply even to new conversations, or if an anchor
  // temporarily isn't available in one client's catalogue.
  const context = [...overlaid, ...updates.flatMap((entry) => entry.directoryPriority ? [{
    directory: entry.directoryPriority.directory, priority: entry.priority, directoryPriority: entry.directoryPriority,
  }] : [])]
  const projected = projectDirectoryPriorities(context)
  return overlaid.map((row, index) => ({ ...row, priority: projected[index]!.priority }))
}

/** One preference per exact directory, shared by every conversation in both clients. */
export async function changePriorityOrder(options: PriorityPaths & {
  directory: string
  direction: "up" | "down"
  expected: readonly ListingRow[]
  load(): Promise<ListingRow[]>
  apply?: Apply
}): Promise<void> {
  await withFileLock(`${options.journalPath}.lock`, async () => {
    await replay(options.journalPath, options.apply ?? apply)
    const rows = await options.load()
    const groups = (input: readonly ListingRow[]) => {
      const result = new Map<string, number>()
      for (const row of input) {
        if (row.terminal !== "open") continue
        const directory = normalizePriorityDirectory(row.directory)
        if (result.has(directory) && result.get(directory) !== row.priority) throw new Error("Prioridades de directorio inconsistentes")
        result.set(directory, row.priority)
      }
      return result
    }
    const projected = projectDirectoryPriorities(rows)
    const current = groups(projected), expected = groups(options.expected)
    if (current.size !== expected.size || [...current].some(([directory, priority]) => expected.get(directory) !== priority)) {
      throw new Error("La lista de prioridades cambió; pulsa r para actualizarla")
    }
    const changes = planPriorityMove([...current].map(([key, priority]) => ({ key, priority })), normalizePriorityDirectory(options.directory), options.direction)
    if (!changes.length) return
    const revision = rows.reduce((maximum, row) => Math.max(maximum, row.directoryPriority?.revision ?? 0), 0) + 1
    if (!Number.isSafeInteger(revision)) throw new Error("La revisión de prioridades supera el máximo entero permitido")
    const values = new Map(projected.map((row) => [normalizePriorityDirectory(row.directory), row.priority]))
    const planned = new Map(changes.map(({ key, priority }) => [key, priority]))
    const updates: IntentUpdate[] = []
    for (const [directory, priority] of planned) {
      const candidates = rows.filter((row) => normalizePriorityDirectory(row.directory) === directory)
      const representatives = new Map<Client, ListingRow>()
      // Reuse native anchors so each keypress writes at most once per client and
      // directory. Archived/closed conversations still retain the preference.
      const ownsPreference = (row: ListingRow) => row.directoryPriority !== undefined
        && normalizePriorityDirectory(row.directoryPriority.directory) === directory
      const foreignPreference = (row: ListingRow) => row.directoryPriority !== undefined && !ownsPreference(row)
      const ordered = [...candidates].sort((left, right) =>
        Number(ownsPreference(right)) - Number(ownsPreference(left))
        || Number(foreignPreference(left)) - Number(foreignPreference(right))
        || Number(right.terminal === "open") - Number(left.terminal === "open")
        || sessionKey(left).localeCompare(sessionKey(right)))
      for (const row of ordered) {
        if (row.degraded && row.schemaVersion === null) throw new Error("No se puede guardar la prioridad con metadata de directorio inválida")
        if (!representatives.has(clientOf(row))) representatives.set(clientOf(row), row)
      }
      for (const [client, row] of representatives) {
        // Moving an anchor must not resurrect stale values in its former
        // directory. Rehome that preference in the same recoverable intent;
        // the map iterator also handles chains of moved anchors.
        if (foreignPreference(row)) {
          const previousDirectory = normalizePriorityDirectory(row.directoryPriority!.directory)
          if (!planned.has(previousDirectory) && values.has(previousDirectory)) {
            planned.set(previousDirectory, values.get(previousDirectory)!)
          }
        }
        const databasePath = client === "claude" ? options.claudeStorePath : client === "codex" ? options.codexDatabasePath : options.databasePath
        if (!databasePath) throw new Error("Falta la base de datos del cliente")
        updates.push({ client, databasePath, sessionID: row.sessionID, priority, expectedPriority: row.priority,
          directoryPriority: { directory, revision, value: priority }, expectedDirectoryPriority: row.directoryPriority ?? null })
      }
    }
    saveIntent(options.journalPath, updates)
    await replay(options.journalPath, options.apply ?? apply)
  })
}
