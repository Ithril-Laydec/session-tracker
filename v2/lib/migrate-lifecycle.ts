import { Database } from "bun:sqlite"
import { closeSync, fsyncSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { METADATA_KEY, readStoredState, record, type Lifecycle } from "./model"

const mapping = { open: "open", reopen: "open", closed: "archived", stash: "stashed" } as const
interface LegacyRow { session_id: string; status: string }
interface NativeRow {
  id: string; parent_id: string | null; directory: string; title: string; metadata: string | null
}
interface Change {
  sessionID: string; legacyStatus: string; beforeMetadata: string | null; afterMetadata: string
}
export interface MigrationReport {
  sourceRows: number; nativeRoots: number; matchedRoots: number; sourceChildren: number
  sourceMissing: number; nativeWithoutSource: number; changed: number; unchanged: number
  lifecycleCounts: Record<Lifecycle, number>; backupPath?: string
}
export interface MigrationOptions {
  databasePath: string; sourcePath: string; apply?: boolean; backupDirectory?: string
}

function readLegacy(path: string): LegacyRow[] {
  const db = new Database(path, { readonly: true, strict: true })
  try {
    // intent_session is the current old st's authority; session-tracker.db is obsolete.
    return db.query<LegacyRow, []>("SELECT session_id,status FROM intent_session ORDER BY session_id").all()
  } finally { db.close() }
}

function plan(db: Database, legacy: LegacyRow[]): { report: MigrationReport; entries: Change[] } {
  const native = db.query<NativeRow, []>("SELECT id,parent_id,directory,title,metadata FROM session ORDER BY id").all()
  const byID = new Map(native.map((row) => [row.id, row]))
  const report: MigrationReport = {
    sourceRows: legacy.length, nativeRoots: native.filter((row) => row.parent_id === null).length,
    matchedRoots: 0, sourceChildren: 0, sourceMissing: 0, nativeWithoutSource: 0,
    changed: 0, unchanged: 0, lifecycleCounts: { open: 0, archived: 0, stashed: 0 },
  }
  const entries: Change[] = []
  const seen = new Set<string>()
  for (const old of legacy) {
    if (typeof old.session_id !== "string" || !old.session_id || seen.has(old.session_id)) {
      throw new Error("Identificador duplicado o inválido en la fuente antigua")
    }
    seen.add(old.session_id)
    const row = byID.get(old.session_id)
    if (!row) { report.sourceMissing++; continue }
    if (row.parent_id !== null) { report.sourceChildren++; continue }
    if (!Object.hasOwn(mapping, old.status)) throw new Error(`Estado antiguo inválido: ${row.id}`)
    const lifecycle = mapping[old.status as keyof typeof mapping]
    let metadata: unknown
    try { metadata = row.metadata === null ? {} : JSON.parse(row.metadata) }
    catch { throw new Error(`Metadatos JSON inválidos: ${row.id}`) }
    if (!record(metadata)) throw new Error(`Metadatos inválidos: ${row.id}`)
    let stored
    try { stored = readStoredState({ id: row.id, directory: row.directory, title: row.title, metadata }) }
    catch { throw new Error(`Metadatos v2 incompatibles: ${row.id}`) }
    report.matchedRoots++
    report.lifecycleCounts[lifecycle]++
    if (stored?.lifecycle === lifecycle) { report.unchanged++; continue }
    const raw = metadata[METADATA_KEY]
    // A fork must not inherit the original conversation's terminal or priority.
    const own = stored && record(raw) ? raw : {}
    const after = { ...metadata, [METADATA_KEY]: { ...own, schemaVersion: 1, sessionID: row.id, lifecycle } }
    entries.push({ sessionID: row.id, legacyStatus: old.status, beforeMetadata: row.metadata, afterMetadata: JSON.stringify(after) })
  }
  report.changed = entries.length
  report.nativeWithoutSource = report.nativeRoots - report.matchedRoots
  return { report, entries }
}

function backup(options: MigrationOptions, report: MigrationReport, entries: Change[]): string {
  const directory = options.backupDirectory ?? join(dirname(options.databasePath), "lifecycle-migration-backups")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, `${Date.now()}-${crypto.randomUUID()}.json`)
  const fd = openSync(path, "wx", 0o600)
  try {
    writeFileSync(fd, JSON.stringify({
      schemaVersion: 1, createdAt: new Date().toISOString(), databasePath: options.databasePath,
      sourcePath: options.sourcePath, report, entries,
    }, null, 2) + "\n")
    fsyncSync(fd)
  } finally { closeSync(fd) }
  for (const parent of [directory, dirname(directory)]) {
    const fd = openSync(parent, "r")
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  return path
}

/** One-off import of organization only. Preview by default; never installs ongoing synchronization. */
export function migrateLifecycle(options: MigrationOptions): MigrationReport {
  options = { ...options, databasePath: realpathSync(options.databasePath), sourcePath: realpathSync(options.sourcePath) }
  if (options.databasePath === options.sourcePath) throw new Error("La fuente antigua y OpenCode deben ser bases distintas")
  const legacy = readLegacy(options.sourcePath)
  const db = new Database(options.databasePath, options.apply
    ? { readwrite: true, create: false, strict: true } : { readonly: true, strict: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    const run = () => {
      const { report, entries } = plan(db, legacy)
      if (!options.apply || !entries.length) return report
      // Persist all before-images before the first write, while the native write lock is held.
      report.backupPath = backup(options, report, entries)
      const update = db.query("UPDATE session SET metadata=? WHERE id=? AND metadata IS ? AND parent_id IS NULL")
      for (const entry of entries) {
        const result = update.run(entry.afterMetadata, entry.sessionID, entry.beforeMetadata)
        if (result.changes !== 1) throw new Error(`La conversación cambió durante la migración: ${entry.sessionID}`)
      }
      return report
    }
    return options.apply ? db.transaction(run).immediate() : db.transaction(run)()
  } finally { db.close() }
}
