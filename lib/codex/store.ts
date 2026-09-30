import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { withFileLock } from "../file-lock"
import { METADATA_KEY, readStoredState, record, type Lifecycle, type StoredTrackerState } from "../model"
import { codexHome as defaultHome, defaultCodexDatabasePath } from "./paths"
import { openCodexRpc, type CodexRpc, type CodexRpcOptions } from "./rpc"
import { isDirectoryPriority, sameDirectoryPriority, type DirectoryPriority } from "../directory-priority"

export const CODEX_ATTACHMENT_TYPE = METADATA_KEY
interface Attachment { id: string; identityKey: string; payload: unknown }
interface Journal { journalVersion: 1; sessionID: string; revision: number; state: Record<string, unknown> }
export interface CodexRecord {
  id: string; directory: string; title: string; archived: boolean
  updatedAt: number; lastActivityAt: number | null; attachments: Attachment[]
}
interface NativeRow {
  id: string; cwd: string; title: string; source: string; archived: number
  updated_at: number; updated_at_ms?: number | null; recency_at?: number | null
  recency_at_ms?: number | null; name?: string | null; is_child: number
}

function columns(db: Database, table: "threads" | "thread_attachments" | "thread_spawn_edges"): Set<string> {
  return new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name))
}
function rootSource(source: unknown): boolean {
  if (typeof source !== "string") return false
  let value: unknown = source
  try { value = JSON.parse(source) } catch { /* Native primitive sources are stored as bare words. */ }
  if (typeof value === "string") return ["cli", "vscode", "exec", "appServer", "app_server", "unknown"].includes(value)
  return record(value) && typeof value.custom === "string" && !value.subagent && !value.subAgent
}
function milliseconds(value: unknown, scale = 1): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value * scale <= 8_640_000_000_000_000
    ? value * scale : null
}

/** Only native metadata, never transcript contents. Opening this reader cannot create a DB. */
export function readCodexRecords(databasePath: string, sessionID?: string): CodexRecord[] {
  const db = new Database(databasePath, { readonly: true, strict: true })
  try {
    db.exec("PRAGMA busy_timeout=2000; BEGIN")
    const threadColumns = columns(db, "threads")
    if (!["id", "cwd", "title", "source", "archived", "updated_at"].every((key) => threadColumns.has(key))) {
      throw new Error("Esquema de conversaciones Codex no compatible")
    }
    const edgeColumns = columns(db, "thread_spawn_edges")
    const hasEdges = edgeColumns.has("child_thread_id")
    const optional = ["name", "updated_at_ms", "recency_at", "recency_at_ms"].filter((key) => threadColumns.has(key))
    const query = `SELECT id,cwd,title,source,archived,updated_at${optional.map((key) => `,${key}`).join("")},
      ${hasEdges ? "EXISTS(SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id=threads.id)" : "0"} AS is_child
      FROM threads ${sessionID === undefined ? "" : "WHERE id=?"} ORDER BY id`
    const rows = (sessionID === undefined ? db.query<NativeRow, []>(query).all() : db.query<NativeRow, [string]>(query).all(sessionID))
      .filter((row) => !row.is_child && rootSource(row.source))
    const attachmentColumns = columns(db, "thread_attachments")
    const attachments = new Map<string, Attachment[]>()
    if (attachmentColumns.size) {
      if (!["id", "thread_id", "attachment_type", "identity_key", "payload"].every((key) => attachmentColumns.has(key))) {
        throw new Error("Esquema de attachments Codex no compatible")
      }
      const sql = `SELECT id,thread_id,identity_key,payload FROM thread_attachments WHERE attachment_type=?${sessionID === undefined ? "" : " AND thread_id=?"}`
      const entries = db.query<{ id: string; thread_id: string; identity_key: string; payload: string }, string[]>(sql)
        .all(CODEX_ATTACHMENT_TYPE, ...(sessionID === undefined ? [] : [sessionID]))
      for (const entry of entries) {
        let payload: unknown
        try { payload = JSON.parse(entry.payload) } catch { payload = null }
        const list = attachments.get(entry.thread_id) ?? []
        list.push({ id: entry.id, identityKey: entry.identity_key, payload }); attachments.set(entry.thread_id, list)
      }
    }
    return rows.map((row) => {
      const updatedAt = milliseconds(row.updated_at_ms) ?? milliseconds(row.updated_at, 1000) ?? 0
      return {
        id: row.id, directory: row.cwd, title: row.name?.trim() || row.title || "Untitled",
        archived: row.archived === 1, updatedAt,
        lastActivityAt: milliseconds(row.recency_at_ms) ?? milliseconds(row.recency_at, 1000) ?? (updatedAt || null),
        attachments: attachments.get(row.id) ?? [],
      }
    })
  } finally { db.close() }
}

function rootRecord(databasePath: string, sessionID: string): CodexRecord {
  const row = readCodexRecords(databasePath, sessionID)[0]
  if (!row) throw new Error("La conversación Codex no existe o no es principal")
  return row
}
function validateState(sessionID: string, raw: Record<string, unknown>): StoredTrackerState {
  const state = readStoredState({ id: sessionID, directory: "", title: "", metadata: { [METADATA_KEY]: raw } })
  if (!state) throw new Error("Los metadatos Codex no pertenecen a esta conversación")
  return state
}

/** Forks copy attachments. Foreign owners never establish state for the new conversation. */
export function decodeCodexJournal(sessionID: string, attachments: readonly Attachment[]): { state: StoredTrackerState; raw: Record<string, unknown>; revision: number } | undefined {
  let selected: Journal | undefined
  for (const { payload } of attachments) {
    if (record(payload) && typeof payload.sessionID === "string" && payload.sessionID !== sessionID) continue
    if (!record(payload) || payload.journalVersion !== 1 || payload.sessionID !== sessionID
      || !Number.isSafeInteger(payload.revision) || Number(payload.revision) < 1 || !record(payload.state)) {
      throw new Error("Journal del tracker Codex no válido o de una versión no compatible")
    }
    validateState(sessionID, payload.state)
    const entry = payload as unknown as Journal
    if (selected?.revision === entry.revision && !isDeepStrictEqual(selected.state, entry.state)) {
      throw new Error("Conflicto de revisiones del tracker Codex")
    }
    if (!selected || entry.revision > selected.revision) selected = entry
  }
  return selected ? { state: validateState(sessionID, selected.state), raw: selected.state, revision: selected.revision } : undefined
}

export function readCodexState(databasePath: string, sessionID: string): StoredTrackerState | undefined {
  const row = readCodexRecords(databasePath, sessionID)[0]
  return row ? decodeCodexJournal(sessionID, row.attachments)?.state : undefined
}
export function readCodexRawState(databasePath: string, sessionID: string): Record<string, unknown> | undefined {
  const row = readCodexRecords(databasePath, sessionID)[0]
  return row ? decodeCodexJournal(sessionID, row.attachments)?.raw : undefined
}

export interface UpdateCodexStateOptions {
  databasePath?: string
  codexHome?: string
  sessionID: string
  /** A namespace patch. Existing unknown fields and recovery data are retained. */
  update(state: StoredTrackerState, raw: Record<string, unknown>): Record<string, unknown>
  openRpc?: (options: CodexRpcOptions) => Promise<CodexRpc>
}

function lockPath(databasePath: string, sessionID: string): string {
  const canonical = realpathSync(databasePath)
  const key = createHash("sha256").update(`${canonical}\0${sessionID}`).digest("hex")
  return join(dirname(canonical), ".session-tracker-locks", `${key}.lock`)
}
async function listAttachments(rpc: CodexRpc, sessionID: string): Promise<Attachment[]> {
  const attachments: Attachment[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const reply: unknown = await rpc.request("thread/attachment/list", { threadId: sessionID, limit: 100, ...(cursor ? { cursor } : {}) })
    if (!record(reply) || !Array.isArray(reply.data) || (reply.nextCursor !== null && reply.nextCursor !== undefined && typeof reply.nextCursor !== "string")) {
      throw new Error("Listado de attachments Codex no válido")
    }
    for (const value of reply.data) {
      if (!record(value)) throw new Error("Attachment Codex no válido")
      if (value.attachmentType !== CODEX_ATTACHMENT_TYPE) continue
      if (typeof value.id !== "string" || typeof value.identityKey !== "string") throw new Error("Attachment Codex no válido")
      attachments.push({ id: value.id, identityKey: value.identityKey, payload: value.payload })
    }
    cursor = typeof reply.nextCursor === "string" ? reply.nextCursor : undefined
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 100) throw new Error("Paginación de attachments Codex no válida")
      seen.add(cursor)
    }
  } while (cursor)
  return attachments
}

async function updateLocked(options: UpdateCodexStateOptions, rpc: CodexRpc): Promise<StoredTrackerState> {
  const row = rootRecord(options.databasePath!, options.sessionID)
  const attachments = await listAttachments(rpc, row.id)
  const previous = decodeCodexJournal(row.id, attachments)
  const state: StoredTrackerState = previous?.state ?? { schemaVersion: 1, sessionID: row.id, lifecycle: row.archived ? "archived" : "open" }
  const raw = previous?.raw ?? { ...state }
  const patch = options.update({ ...state }, structuredClone(raw))
  if (!record(patch)) throw new Error("Actualización del tracker Codex no válida")
  const nextRaw = { ...raw, ...patch }
  const next = validateState(row.id, nextRaw)
  if (previous && isDeepStrictEqual(nextRaw, raw)) return next
  const revision = (previous?.revision ?? 0) + 1
  if (!Number.isSafeInteger(revision)) throw new Error("Demasiadas revisiones del tracker Codex")
  const payload: Journal = { journalVersion: 1, sessionID: row.id, revision, state: nextRaw }
  const identityKey = `${revision}:${randomUUID()}`
  const response: unknown = await rpc.request("thread/attachment/add", { threadId: row.id, attachmentType: CODEX_ATTACHMENT_TYPE, identityKey, payload })
  if (!record(response) || !record(response.attachment) || response.attachment.identityKey !== identityKey
    || !isDeepStrictEqual(response.attachment.payload, payload)) throw new Error("Codex no confirmó la revisión del tracker")
  // Commit before cleanup: interruption at any point preserves a complete newest revision.
  for (const attachment of attachments) {
    try { await rpc.request("thread/attachment/remove", { threadId: row.id, attachmentType: CODEX_ATTACHMENT_TYPE, identityKey: attachment.identityKey }) }
    catch { break /* The committed state remains authoritative; retry cleanup on the next write. */ }
  }
  return next
}

export async function updateCodexState(options: UpdateCodexStateOptions): Promise<StoredTrackerState> {
  const home = options.codexHome ?? defaultHome()
  const databasePath = options.databasePath ?? defaultCodexDatabasePath({ ...process.env, CODEX_HOME: home })
  return withFileLock(lockPath(databasePath, options.sessionID), async () => {
    rootRecord(databasePath, options.sessionID)
    const rpc = await (options.openRpc ?? openCodexRpc)({ codexHome: home, databasePath })
    try { return await updateLocked({ ...options, databasePath }, rpc) } finally { await rpc.close() }
  }, 2)
}

const lifecycleCycle: Record<Lifecycle, Lifecycle> = { open: "archived", archived: "stashed", stashed: "open" }
export async function cycleCodexLifecycle(databasePath: string, sessionID: string): Promise<Lifecycle> {
  return (await updateCodexState({ databasePath, sessionID, update: (state) => ({ lifecycle: lifecycleCycle[state.lifecycle] }) })).lifecycle
}
export async function setCodexPriority(databasePath: string, sessionID: string, priority: number): Promise<void> {
  if (!Number.isSafeInteger(priority) || priority < 0) throw new Error("Prioridad inválida")
  await updateCodexState({ databasePath, sessionID, update: () => ({ priority }) })
}

export interface CodexPriorityUpdate {
  sessionID: string
  priority: number
  expectedPriority?: number
  directoryPriority?: DirectoryPriority
  expectedDirectoryPriority?: DirectoryPriority | null
}
/** The caller journals cross-client ordering; replay accepts both the expected and committed value. */
export async function setCodexPriorities(databasePath: string, updates: readonly CodexPriorityUpdate[], options: {
  codexHome?: string; openRpc?: (options: CodexRpcOptions) => Promise<CodexRpc>
} = {}): Promise<void> {
  if (new Set(updates.map((item) => item.sessionID)).size !== updates.length
    || updates.some((item) => !Number.isSafeInteger(item.priority) || item.priority < 0
      || (item.expectedPriority !== undefined && (!Number.isSafeInteger(item.expectedPriority) || item.expectedPriority < 0))
      || (item.directoryPriority !== undefined && (!isDirectoryPriority(item.directoryPriority) || item.directoryPriority.value !== item.priority))
      || (item.expectedDirectoryPriority !== undefined && item.expectedDirectoryPriority !== null && !isDirectoryPriority(item.expectedDirectoryPriority)))) {
    throw new Error("Prioridades Codex inválidas")
  }
  if (!updates.length) return
  const ids = updates.map((item) => item.sessionID).sort()
  async function locked(index: number): Promise<void> {
    if (index < ids.length) return withFileLock(lockPath(databasePath, ids[index]!), () => locked(index + 1), 15)
    for (const update of updates) {
      const row = rootRecord(databasePath, update.sessionID)
      const state = decodeCodexJournal(row.id, row.attachments)?.state
      const current = state?.priority ?? 0
      const expectedStamp = update.expectedDirectoryPriority === undefined
        || sameDirectoryPriority(state?.directoryPriority, update.expectedDirectoryPriority)
      const expected = (update.expectedPriority === undefined || current === update.expectedPriority) && expectedStamp
      const committed = current === update.priority && (update.directoryPriority === undefined
        ? expectedStamp : sameDirectoryPriority(state?.directoryPriority, update.directoryPriority))
      if (!expected && !committed) throw new Error("La prioridad Codex cambió; actualiza el listado")
    }
    const rpc = await (options.openRpc ?? openCodexRpc)({ databasePath, codexHome: options.codexHome ?? defaultHome() })
    try {
      for (const item of updates) await updateLocked({ databasePath, sessionID: item.sessionID, update: () => ({
        priority: item.priority, ...(item.directoryPriority === undefined ? {} : { directoryPriority: item.directoryPriority }),
      }) }, rpc)
    } finally { await rpc.close() }
  }
  await locked(0)
}
