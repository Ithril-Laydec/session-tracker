import { listClaudeRootSessions } from "./claude/catalog"
import { defaultClaudeStorePath } from "./claude/paths"
import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve, relative, isAbsolute } from "node:path"
import { createDesktopPorts } from "./desktop-runtime"
import { listRootSessions, type RootCatalogRow } from "./catalog"
import { parseSnapshot, windowSlots, type Activity, type DesktopPorts, type DesktopSnapshot, type ProcessIdentity } from "./desktop"
import type { Lifecycle } from "./model"
import { clientOf, sessionKey, type Client } from "./client"
import { listCodexRootSessions } from "./codex/catalog"
import { defaultCodexDatabasePath } from "./codex/paths"

export interface ListingRow extends RootCatalogRow {
  /** Optional presentation hint populated only by st; native catalogs and terminal intent remain complete. */
  empty?: boolean
  activity: Activity | null
  /** Snapshot timestamp invalidates lazy message dates even when session.time_updated is unchanged. */
  activityObservedAt?: number | null
  /** A slot is unambiguous only when every located instance shares it. */
  slot: number | null
  slots: number[]
  live: boolean
  degraded: boolean
}

/** Native metadata is authoritative; runtime observations only add activity and location. */
export async function loadListing(options: {
  databasePath: string
  codexDatabasePath?: string
  includeClaude?: boolean
  claudeStorePath?: string
  includeCodex?: boolean
  onSourceError?: (client: Client, error: unknown) => void
  runtimeDirectory?: string
  ports?: DesktopPorts
}): Promise<ListingRow[]> {
  const combined = options.includeCodex || options.codexDatabasePath !== undefined
  const catalogs: RootCatalogRow[] = []
  const failures: unknown[] = []
  let available = false
  let codexDatabasePath = options.codexDatabasePath
  if (combined && !codexDatabasePath) {
    try { codexDatabasePath = defaultCodexDatabasePath() }
    catch (error) { failures.push(error); options.onSourceError?.("codex", error) }
  }
  const sources = [
    { client: "opencode" as const, path: options.databasePath, read: listRootSessions },
    ...(combined && codexDatabasePath ? [{ client: "codex" as const, path: codexDatabasePath, read: listCodexRootSessions }] : []),
  ]
  for (const source of sources) {
    if (combined && !existsSync(source.path)) continue
    try { catalogs.push(...source.read(source.path)); available = true }
    catch (error) { failures.push(error); options.onSourceError?.(source.client, error) }
  }
  if (options.includeClaude !== false && (options.includeClaude || options.claudeStorePath)) {
    try { catalogs.push(...listClaudeRootSessions(options.claudeStorePath ?? defaultClaudeStorePath())); available = true }
    catch(error) { failures.push(error); options.onSourceError?.("claude",error) }
  }
  if (failures.length && !available) throw failures[0]
  const rows: ListingRow[] = catalogs.map((row) => ({
    ...row, client: clientOf(row), activity: null, activityObservedAt: null, slot: null, slots: [], live: false,
  }))
  const ports = options.ports ?? (options.runtimeDirectory ? createDesktopPorts(options.runtimeDirectory) : undefined)
  const watch = (identities: readonly ProcessIdentity[]) => {
    try { ports?.watchProcesses?.(identities) }
    catch {
      for (const row of rows) { row.activity = null; row.degraded = true }
    }
  }
  if (!ports || !rows.length) { watch([]); return sortListing(rows) }
  const sessions = new Map(rows.map((row) => [sessionKey(row), row]))
  let snapshots: DesktopSnapshot[]
  let bootID: string
  try {
    snapshots = (await ports.readSnapshots()).flatMap((file) => {
      const snapshot = parseSnapshot(file.content)
      if (snapshot && clientOf(snapshot.observation) === "codex" && snapshot.codexDatabasePath
        && (!codexDatabasePath || resolve(snapshot.codexDatabasePath) !== resolve(codexDatabasePath))) return []
      if (snapshot && clientOf(snapshot.observation) === "claude" && snapshot.claudeStorePath
        && resolve(snapshot.claudeStorePath) !== resolve(options.claudeStorePath ?? defaultClaudeStorePath())) return []
      return snapshot && sessions.has(sessionKey(snapshot.observation)) ? [snapshot] : []
    })
    if (!snapshots.length) { watch([]); return sortListing(rows) }
    bootID = await ports.readBootID()
  } catch {
    for (const row of rows) row.degraded = true
    watch([])
    return sortListing(rows)
  }
  const processes = new Map<number, ReturnType<DesktopPorts["readProcess"]>>()
  async function alive(identity: ProcessIdentity) {
    if (identity.bootID !== bootID) return false
    let result = processes.get(identity.pid)
    if (!result) {
      result = ports!.readProcess(identity.pid).catch(() => undefined)
      processes.set(identity.pid, result)
    }
    const current = await result
    return current?.startTicks === identity.startTicks && current.state !== "Z" && current.state !== "X"
  }
  const live = (await Promise.all(snapshots.map(async (snapshot) =>
    await alive(snapshot.process) ? snapshot : undefined,
  ))).filter((snapshot) => snapshot !== undefined)
  const selected = new Map<string, DesktopSnapshot[]>()
  for (const snapshot of live) {
    const id = sessionKey(snapshot.observation)
    const observations = selected.get(id) ?? []
    observations.push(snapshot)
    selected.set(id, observations)
  }
  for (const [id, observations] of selected) {
    const row = sessions.get(id)!
    row.live = true
    const newest = Math.max(...observations.map((snapshot) => snapshot.observation.observedAt))
    row.activityObservedAt = newest
    const current = observations.filter((snapshot) => snapshot.observation.observedAt === newest)
    const activities = new Set(current.map((snapshot) => snapshot.observation.activity))
    row.activity = activities.size === 1 ? current[0]!.observation.activity : null
    row.degraded ||= row.activity === null || current.some((snapshot) => snapshot.observation.error !== undefined)
  }
  const located = (await Promise.all(live.map(async (snapshot) =>
    snapshot.kitty && await alive(snapshot.kitty) ? snapshot : undefined,
  ))).filter((snapshot) => snapshot !== undefined)
  const identities = new Map<number, ProcessIdentity>()
  for (const snapshot of live) identities.set(snapshot.process.pid, snapshot.process)
  for (const snapshot of located) identities.set(snapshot.kitty!.pid, snapshot.kitty!)
  watch([...identities.values()])
  if (!located.length) return sortListing(rows)
  let locations: Map<number, number>
  try { locations = windowSlots(await ports.readTree()) }
  catch {
    for (const snapshot of located) sessions.get(sessionKey(snapshot.observation))!.degraded = true
    return sortListing(rows)
  }
  const windows = new Map<number, Promise<readonly number[]>>()
  await Promise.all(located.map(async (snapshot) => {
    const row = sessions.get(sessionKey(snapshot.observation))!
    const pid = snapshot.kitty!.pid
    let result = windows.get(pid)
    if (!result) {
      result = ports.findKittyWindows(pid)
      windows.set(pid, result)
    }
    try {
      const slots = new Set((await result).flatMap((id) => locations.has(id) ? [locations.get(id)!] : []))
      // PID cannot choose an OS window when one Kitty owns windows on different slots.
      if (slots.size === 1) row.slots.push([...slots][0]!)
    } catch { row.degraded = true }
  }))
  for (const row of rows) {
    row.slots = [...new Set(row.slots)].sort((left, right) => left - right)
    row.slot = row.slots.length === 1 ? row.slots[0]! : null
  }
  return sortListing(rows)
}

export interface ListingFilters {
  cwd?: string
  all?: boolean
  project?: string
  search?: string
  restore?: boolean
  lifecycle?: Lifecycle
}

function within(directory: string, scope: string) {
  const path = relative(resolve(scope), resolve(directory))
  return path === "" || (path !== ".." && !path.startsWith("../") && !isAbsolute(path))
}

/** Resolve aliases while retaining history under descendants that no longer exist. */
function physicalPath(path: string, cache: Map<string, string>): string {
  const absolute = resolve(path)
  const known = cache.get(absolute)
  if (known !== undefined) return known
  let physical: string
  try { physical = realpathSync.native(absolute) }
  catch {
    const parent = dirname(absolute)
    physical = parent === absolute ? absolute : join(physicalPath(parent, cache), basename(absolute))
  }
  cache.set(absolute, physical)
  return physical
}

export const normalizeSearch = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase()

/** Opt-out for automated jobs; presentation only, without mutating native sessions. */
function ignoredDirectory(directory: string, cache: Map<string, boolean>): boolean {
  const path = resolve(directory)
  const known = cache.get(path)
  if (known !== undefined) return known
  const parent = dirname(path)
  const ignored = existsSync(join(path, ".st-ignore")) || (parent !== path && ignoredDirectory(parent, cache))
  cache.set(path, ignored)
  return ignored
}

export function filterListing(rows: readonly ListingRow[], filters: ListingFilters = {}): ListingRow[] {
  const scope = filters.project ?? (filters.all ? undefined : filters.cwd)
  // Cache each distinct directory for this projection, without retaining stale symlink targets.
  const physical = new Map<string, string>()
  const ignored = new Map<string, boolean>()
  const terms = normalizeSearch(filters.search?.trim() ?? "").split(/\s+/).filter(Boolean)
  return rows.filter((row) =>
    (filters.restore || (!ignoredDirectory(row.directory, ignored) && !ignoredDirectory(physicalPath(row.directory, physical), ignored))) &&
    (filters.restore || clientOf(row) !== "codex" || row.empty !== true) &&
    (!scope || within(row.directory, scope) || within(physicalPath(row.directory, physical), physicalPath(scope, physical))) &&
    (!filters.restore || row.terminal === "open") &&
    (!filters.lifecycle || row.lifecycle === filters.lifecycle) &&
    terms.every((term) => normalizeSearch(`${row.title}\n${row.sessionID}\n${row.directory}\n${clientOf(row)}\n${row.localProvider ? "local" : ""}`).includes(term)),
  )
}

const lifecycleOrder: Record<Lifecycle, number> = { open: 0, archived: 1, stashed: 2 }

export function sortListing(rows: readonly ListingRow[], groupLifecycle = (row: ListingRow) => row.lifecycle): ListingRow[] {
  return [...rows].sort((left, right) =>
    lifecycleOrder[groupLifecycle(left)] - lifecycleOrder[groupLifecycle(right)] ||
    right.updatedAt - left.updatedAt || sessionKey(left).localeCompare(sessionKey(right)),
  )
}

export function sortPriorityListing(rows: readonly ListingRow[]): ListingRow[] {
  return [...rows].sort((left, right) => right.priority - left.priority || sessionKey(left).localeCompare(sessionKey(right)))
}
