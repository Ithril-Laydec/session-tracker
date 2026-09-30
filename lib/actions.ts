import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, parse, relative } from "node:path"
import { METADATA_KEY, readStoredState, record, type Lifecycle, type StoredTrackerState } from "./model"
import { planPriorityMove } from "./priority-order"
import { isDirectoryPriority, sameDirectoryPriority, type DirectoryPriority } from "./directory-priority"

interface SessionRow { id: string; parent_id: string | null; directory: string; title: string; metadata: string | null; time_archived: number | null }
const lifecycleCycle: Record<Lifecycle, Lifecycle> = { open: "archived", archived: "stashed", stashed: "open" }

function transaction<T>(databasePath: string, action: (db: Database) => T): T {
  const db = new Database(databasePath, { readwrite: true, create: false, strict: true })
  try {
    db.exec("PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON")
    return db.transaction(() => action(db)).immediate()
  } finally { db.close() }
}

function session(db: Database, sessionID: string) {
  const row = db.query<SessionRow, [string]>("SELECT id, parent_id, directory, title, metadata, time_archived FROM session WHERE id=?").get(sessionID)
  if (!row) throw new Error("La conversación ya no existe")
  if (row.parent_id !== null) throw new Error("Sólo se pueden modificar conversaciones principales")
  const metadata: unknown = row.metadata === null ? {} : JSON.parse(row.metadata)
  if (!record(metadata)) throw new Error("Los metadatos de la conversación no son válidos")
  const stored = readStoredState({ id: row.id, directory: row.directory, title: row.title, metadata })
  const state: StoredTrackerState = stored ?? {
    schemaVersion: 1, sessionID, lifecycle: row.time_archived === null ? "open" : "archived",
  }
  return { row, metadata, state }
}

function save(db: Database, entry: ReturnType<typeof session>, state: StoredTrackerState) {
  const raw = entry.metadata[METADATA_KEY]
  const namespace = record(raw) && raw.sessionID === state.sessionID ? raw : {}
  const metadata = { ...entry.metadata, [METADATA_KEY]: { ...namespace, ...state } }
  db.query("UPDATE session SET metadata=? WHERE id=?").run(JSON.stringify(metadata), state.sessionID)
}

/** Only organization changes; a legacy conversation keeps its unknown terminal intent. */
export function cycleLifecycle(databasePath: string, sessionID: string): Lifecycle {
  return transaction(databasePath, (db) => {
    const entry = session(db, sessionID)
    const lifecycle = lifecycleCycle[entry.state.lifecycle]
    save(db, entry, { ...entry.state, lifecycle })
    return lifecycle
  })
}

export function setPriority(databasePath: string, sessionID: string, priority: number): void {
  if (!Number.isSafeInteger(priority) || priority < 0) throw new Error("Prioridad inválida")
  transaction(databasePath, (db) => {
    const entry = session(db, sessionID)
    save(db, entry, { ...entry.state, priority })
  })
}

export interface PriorityRow { sessionID: string; priority: number }

export interface PriorityUpdate extends PriorityRow {
  expectedPriority?: number
  directoryPriority?: DirectoryPriority
  expectedDirectoryPriority?: DirectoryPriority | null
}

/** Idempotent replay of one client's part of a durable cross-client ordering intent. */
export function setPriorities(databasePath: string, updates: readonly PriorityUpdate[]): void {
  if (!updates.length) return
  if (new Set(updates.map((row) => row.sessionID)).size !== updates.length
    || updates.some((row) => !Number.isSafeInteger(row.priority) || row.priority < 0
      || (row.expectedPriority !== undefined && (!Number.isSafeInteger(row.expectedPriority) || row.expectedPriority < 0))
      || (row.directoryPriority !== undefined && (!isDirectoryPriority(row.directoryPriority) || row.directoryPriority.value !== row.priority))
      || (row.expectedDirectoryPriority !== undefined && row.expectedDirectoryPriority !== null && !isDirectoryPriority(row.expectedDirectoryPriority)))) {
    throw new Error("Lista de prioridades inválida")
  }
  transaction(databasePath, (db) => {
    const entries = updates.map((update) => {
      const entry = session(db, update.sessionID)
      const previous = entry.state.priority ?? 0
      const expectedStamp = update.expectedDirectoryPriority === undefined
        || sameDirectoryPriority(entry.state.directoryPriority, update.expectedDirectoryPriority)
      const expected = (update.expectedPriority === undefined || previous === update.expectedPriority) && expectedStamp
      const committed = previous === update.priority && (update.directoryPriority === undefined
        ? expectedStamp : sameDirectoryPriority(entry.state.directoryPriority, update.directoryPriority))
      if (!expected && !committed) {
        throw new Error("Las prioridades cambiaron fuera de st; no se ha sobrescrito el nuevo orden")
      }
      return { entry, update }
    })
    for (const { entry, update } of entries) {
      if ((entry.state.priority ?? 0) !== update.priority
        || (update.directoryPriority !== undefined && !sameDirectoryPriority(entry.state.directoryPriority, update.directoryPriority))) {
        save(db, entry, { ...entry.state, priority: update.priority,
          ...(update.directoryPriority === undefined ? {} : { directoryPriority: update.directoryPriority }) })
      }
    }
  })
}

/** Legacy session ordering; the combined selector groups directories in priorities.ts. */
export function adjustPriority(databasePath: string, sessionID: string, direction: "up" | "down", rows: readonly PriorityRow[]): void {
  if (direction !== "up" && direction !== "down") throw new Error("Dirección de prioridad inválida")
  transaction(databasePath, (db) => {
    if (new Set(rows.map((row) => row.sessionID)).size !== rows.length) throw new Error("Lista de prioridades inválida")
    const entries = rows.map((row) => {
      const entry = session(db, row.sessionID)
      if (entry.state.lifecycle !== "open" || entry.state.terminal !== "open"
        || (entry.state.priority ?? 0) !== row.priority) throw new Error("La lista de prioridades cambió; actualízala antes de mover")
      return entry
    })
    const byID = new Map(entries.map((entry) => [entry.state.sessionID, entry]))
    const changes = planPriorityMove(entries.map((entry) => ({ key: entry.state.sessionID, priority: entry.state.priority ?? 0 })), sessionID, direction)
    for (const { key, priority } of changes) {
      const entry = byID.get(key)!
      save(db, entry, { ...entry.state, priority })
    }
  })
}

function git(directory: string, ...args: string[]) {
  const env = { ...process.env }
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CEILING_DIRECTORIES", "GIT_IMPLICIT_WORK_TREE", "GIT_PREFIX"]) delete env[key]
  const result = spawnSync("git", ["-C", directory, ...args], { encoding: "utf8", env, timeout: 5000 })
  return result.status === 0 ? result.stdout.trimEnd() : undefined
}

export function remoteProjectID(remote: string): string | undefined {
  let host: string, path: string
  try {
    const url = new URL(remote.trim())
    if (url.protocol === "file:") return undefined
    host = url.hostname; path = url.pathname
  } catch {
    const match = remote.trim().match(/^(?:[^@/:]+@)?([^/:]+):(.+)$/)
    if (!match) return undefined
    host = match[1]!; path = match[2]!
  }
  path = path.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "")
  return host && path ? createHash("sha1").update(`git-remote:${host.toLowerCase()}/${path}`).digest("hex") : undefined
}

export interface DestinationProject { directory: string; projectID: string; path: string }

/** Mirrors native OpenCode resolution, without registering projects or changing Git files. */
export function resolveDestination(directory: string): DestinationProject {
  if (!isAbsolute(directory)) throw new Error("El directorio de destino debe ser absoluto")
  directory = realpathSync(directory)
  if (!statSync(directory).isDirectory()) throw new Error("El destino no es un directorio")
  let ancestor = directory
  while (!existsSync(join(ancestor, ".git")) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
  if (!existsSync(join(ancestor, ".git"))) return { directory, projectID: "global", path: relative(parse(directory).root, directory) }
  const root = git(directory, "rev-parse", "--path-format=absolute", "--show-toplevel")
  const common = git(directory, "rev-parse", "--path-format=absolute", "--git-common-dir")
  if (!root || !common) throw new Error("No se puede resolver el proyecto Git de destino")
  const remote = git(directory, "remote", "get-url", "origin")
  let projectID = remote === undefined ? undefined : remoteProjectID(remote)
  if (!projectID) {
    try { projectID = readFileSync(join(common, "opencode"), "utf8").trim() || undefined } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  projectID ??= git(directory, "rev-list", "--max-parents=0", "HEAD")?.split("\n").filter(Boolean).sort()[0] ?? "global"
  return { directory, projectID, path: relative(root, directory).replaceAll("\\", "/") }
}

/** Caller checks live processes; only the stored location moves, never conversation history. */
export function moveDirectory(databasePath: string, sessionID: string, directory: string, options: {
  resolveDestination?: (directory: string) => DestinationProject
  now?: () => number
} = {}): void {
  const destination = (options.resolveDestination ?? resolveDestination)(directory)
  transaction(databasePath, (db) => {
    const entry = session(db, sessionID)
    if (entry.row.directory === destination.directory) return
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(session)").all().map((row) => row.name))
    if (!columns.has("project_id")) throw new Error("El esquema de OpenCode no permite trasladar esta conversación")
    if (!db.query("SELECT 1 FROM project WHERE id=?").get(destination.projectID)) {
      throw new Error("Proyecto de destino no registrado; abre OpenCode en ese directorio primero")
    }
    const original = db.query("SELECT * FROM session WHERE id=?").get(sessionID)
    const backupDirectory = join(dirname(realpathSync(databasePath)), "session-move-backups")
    mkdirSync(backupDirectory, { recursive: true, mode: 0o700 })
    const backup = join(backupDirectory, `${Date.now()}-${crypto.randomUUID()}.json`)
    const fd = openSync(backup, "wx", 0o600)
    try { writeFileSync(fd, `${JSON.stringify({ database: realpathSync(databasePath), session: original }, null, 2)}\n`); fsyncSync(fd) }
    finally { closeSync(fd) }
    for (const directory of [backupDirectory, dirname(backupDirectory)]) {
      const fd = openSync(directory, "r")
      try { fsyncSync(fd) } finally { closeSync(fd) }
    }
    const updates = ["project_id=?", "directory=?"]
    const values: (string | number)[] = [destination.projectID, destination.directory]
    if (columns.has("path")) { updates.push("path=?"); values.push(destination.path) }
    if (columns.has("workspace_id")) updates.push("workspace_id=NULL")
    if (columns.has("time_updated")) { updates.push("time_updated=?"); values.push((options.now ?? Date.now)()) }
    db.query(`UPDATE session SET ${updates.join(",")} WHERE id=?`).run(...values, sessionID)
  })
}
