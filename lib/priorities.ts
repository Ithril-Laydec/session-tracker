import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { setPriorities, type PriorityUpdate } from "./actions"
import { clientOf, sessionKey, type Client } from "./client"
import { setCodexPriorities } from "./codex/store"
import { withFileLock } from "./file-lock"
import type { ListingRow } from "./listing"

interface IntentUpdate extends PriorityUpdate { client: Client; databasePath: string }
interface PriorityIntent { schemaVersion: 1; updates: IntentUpdate[] }
export interface PriorityPaths { databasePath: string; codexDatabasePath?: string; journalPath: string }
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
  if (intent?.schemaVersion !== 1 || !Array.isArray(intent.updates) || intent.updates.some((entry) =>
    !entry || !["opencode", "codex"].includes(entry.client) || typeof entry.databasePath !== "string" || !isAbsolute(entry.databasePath)
    || typeof entry.sessionID !== "string" || !entry.sessionID || !Number.isSafeInteger(entry.priority) || entry.priority < 0
    || !Number.isSafeInteger(entry.expectedPriority) || entry.expectedPriority! < 0)) throw new Error("La intención de prioridades guardada no es válida")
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
  try { writeFileSync(fd, JSON.stringify({ schemaVersion: 1, updates } satisfies PriorityIntent) + "\n"); fsyncSync(fd) }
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
    if (client === "codex") await setCodexPriorities(databasePath, batch)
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
  const updates = readIntent(paths.journalPath)?.updates ?? []
  const ranks = new Map(updates.filter((entry) => entry.databasePath === (entry.client === "codex" ? paths.codexDatabasePath : paths.databasePath))
    .map((entry) => [sessionKey(entry), entry.priority]))
  return rows.map((row) => ranks.has(sessionKey(row)) ? { ...row, priority: ranks.get(sessionKey(row))! } : row)
}

/** One global preference, persisted as a small intent before writing either client's state. */
export async function changePriorityOrder(options: PriorityPaths & {
  key: string
  direction: "up" | "down"
  expected: readonly ListingRow[]
  load(): Promise<ListingRow[]>
  apply?: Apply
}): Promise<void> {
  await withFileLock(`${options.journalPath}.lock`, async () => {
    await replay(options.journalPath, options.apply ?? apply)
    const rows = (await options.load()).filter((row) => row.lifecycle === "open" && row.terminal === "open" && row.live)
      .sort((left, right) => right.priority - left.priority || sessionKey(left).localeCompare(sessionKey(right)))
    if (rows.length !== options.expected.length || rows.some((row) => !options.expected.some((old) => sessionKey(old) === sessionKey(row) && old.priority === row.priority))) {
      throw new Error("La lista de prioridades cambió; pulsa r para actualizarla")
    }
    const position = rows.findIndex((row) => sessionKey(row) === options.key)
    if (position < 0) throw new Error("La conversación no está en la lista de prioridades")
    const next = position + (options.direction === "up" ? -1 : 1)
    if (next < 0 || next >= rows.length) return
    ;[rows[position], rows[next]] = [rows[next]!, rows[position]!]
    const updates = rows.flatMap((row, index): IntentUpdate[] => {
      const priority = rows.length - index - 1
      if (row.priority === priority) return []
      const client = clientOf(row)
      const databasePath = client === "codex" ? options.codexDatabasePath : options.databasePath
      if (!databasePath) throw new Error("Falta la base de datos del cliente")
      return [{ client, databasePath, sessionID: row.sessionID, priority, expectedPriority: row.priority }]
    })
    if (!updates.length) return
    saveIntent(options.journalPath, updates)
    await replay(options.journalPath, options.apply ?? apply)
  })
}
