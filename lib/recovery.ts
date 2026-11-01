import { Database } from "bun:sqlite"
import { isAbsolute } from "node:path"
import type { Client, SessionRef } from "./client"
import { METADATA_KEY, readStoredState, record } from "./model"
import { validSlot } from "./workspace-layout"

export interface RecoveryPlacement {
  slot: number
  output: string
  /** Horizontal monitor position, starting at zero. */
  monitorIndex: number
}
export interface RecoveryInfo {
  placement?: RecoveryPlacement
  profile?: "personal" | "gentle-ai"
  claudeHome?: string
  claudeStorePath?: string
  codexHome?: string
  codexDatabasePath?: string
}
export interface RecoverySession extends SessionRef {
  directory: string
  title: string
  recovery?: RecoveryInfo
  localProvider?: "ollama" | "lmstudio"
  localModel?: string
}

function isPlacement(value: unknown): value is RecoveryPlacement {
  return record(value) && validSlot(value.slot)
    && typeof value.output === "string" && /^[a-zA-Z0-9._-]+$/.test(value.output)
    && Number.isSafeInteger(value.monitorIndex) && Number(value.monitorIndex) >= 0
}

/** Invalid optional recovery data must not make a valid conversation unrestorable. */
export function readRecoveryInfo(raw: unknown, client: Client = "opencode"): RecoveryInfo | undefined {
  if (!record(raw)) return
  const placement = isPlacement(raw.placement) ? {
    slot: raw.placement.slot, output: raw.placement.output, monitorIndex: raw.placement.monitorIndex,
  } : undefined
  return {
    ...(client === "opencode" ? { profile: raw.profile === "gentle-ai" ? "gentle-ai" as const : "personal" as const } : {}),
    ...(client === "claude" && typeof raw.claudeHome === "string" && isAbsolute(raw.claudeHome) ? { claudeHome: raw.claudeHome } : {}),
    ...(client === "claude" && typeof raw.claudeStorePath === "string" && isAbsolute(raw.claudeStorePath) ? { claudeStorePath: raw.claudeStorePath } : {}),
    ...(client === "codex" && typeof raw.codexHome === "string" && isAbsolute(raw.codexHome) ? { codexHome: raw.codexHome } : {}),
    ...(client === "codex" && typeof raw.codexDatabasePath === "string" && isAbsolute(raw.codexDatabasePath) ? { codexDatabasePath: raw.codexDatabasePath } : {}),
    ...(placement ? { placement } : {}),
  }
}

interface SessionRow {
  id: string
  parent_id: string | null
  directory: string
  title: string
  metadata: string | null
}

function tracked(row: SessionRow) {
  if (row.parent_id !== null) return
  try {
    const metadata: unknown = row.metadata === null ? {} : JSON.parse(row.metadata)
    if (!record(metadata)) return
    const state = readStoredState({ id: row.id, directory: row.directory, title: row.title, metadata })
    const namespace = metadata[METADATA_KEY]
    if (!state || !record(namespace)) return
    return { metadata, namespace, state }
  } catch { return }
}

/** Reads session metadata only: message/part history is deliberately outside this query. */
export function listRecoverySessions(databasePath: string): RecoverySession[] {
  const db = new Database(databasePath, { readonly: true, strict: true })
  try {
    db.exec("PRAGMA busy_timeout = 2000")
    const rows = db.query<SessionRow, []>(
      "SELECT id,parent_id,directory,title,metadata FROM session WHERE parent_id IS NULL ORDER BY id",
    ).all()
    return rows.flatMap((row) => {
      const entry = tracked(row)
      if (entry?.state.terminal !== "open") return []
      const recovery = readRecoveryInfo(entry.namespace.recovery)
      return [{ sessionID: row.id, directory: row.directory, title: row.title, ...(recovery ? { recovery } : {}) }]
    })
  } finally { db.close() }
}

export type RecoverySaveResult = "changed" | "unchanged" | "untracked"

/** Distinguish a cacheable no-op from a root whose initial metadata is not ready. */
export function saveRecoveryInfoResult(databasePath: string, sessionID: string, info: RecoveryInfo): RecoverySaveResult {
  if (!record(info) || (info.profile !== "personal" && info.profile !== "gentle-ai")
    || (info.placement !== undefined && !isPlacement(info.placement))) throw new Error("Invalid recovery information")
  const db = new Database(databasePath, { readwrite: true, create: false, strict: true })
  try {
    db.exec("PRAGMA busy_timeout = 2000")
    return db.transaction((): RecoverySaveResult => {
      const row = db.query<SessionRow, [string]>(
        "SELECT id,parent_id,directory,title,metadata FROM session WHERE id=?",
      ).get(sessionID)
      const entry = row ? tracked(row) : undefined
      if (!entry) return "untracked"
      const previous = record(entry.namespace.recovery) ? entry.namespace.recovery : {}
      const recovery = {
        ...previous, profile: info.profile,
        ...(info.placement ? { placement: {
          ...(record(previous.placement) ? previous.placement : {}), ...info.placement,
        } } : {}),
      }
      if (JSON.stringify(previous) === JSON.stringify(recovery)) return "unchanged"
      const metadata = { ...entry.metadata, [METADATA_KEY]: { ...entry.namespace, recovery } }
      db.query("UPDATE session SET metadata=? WHERE id=?").run(JSON.stringify(metadata), sessionID)
      return "changed"
    }).immediate()
  } finally { db.close() }
}

/** Save location without touching conversation activity or establishing terminal intent. */
export function saveRecoveryInfo(databasePath: string, sessionID: string, info: RecoveryInfo): boolean {
  return saveRecoveryInfoResult(databasePath, sessionID, info) === "changed"
}
