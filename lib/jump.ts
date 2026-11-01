import { defaultClaudeStorePath } from "./claude/paths"
import { createDesktopPorts } from "./desktop-runtime"
import { resolve } from "node:path"
import { clientOf, sessionKey, type SessionRef } from "./client"
import { defaultCodexDatabasePath } from "./codex/paths"
import { parseSnapshot, type DesktopPorts, type ProcessIdentity } from "./desktop"
import { loadListing, type ListingRow } from "./listing"
import { projectPriorityIntent } from "./priorities"
import { projectDirectoryPriorities } from "./directory-priority"

export interface JumpCandidate extends SessionRef {
  workspace: number
  monitor: string
  x11_window: number
}

interface WindowLocation { workspace: number; monitor: string }
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Follow the actual output/workspace ancestry, including floating containers. */
export function jumpWindows(tree: unknown) {
  const locations = new Map<number, WindowLocation>()
  const focused = new Set<number>()
  function visit(value: unknown, monitor?: string, workspace?: number) {
    if (!object(value)) return
    if (value.type === "output") {
      monitor = typeof value.name === "string" && /^[a-zA-Z0-9._-]+$/.test(value.name) ? value.name : undefined
      workspace = undefined
    }
    if (value.type === "workspace") workspace = Number.isSafeInteger(value.num) && Number(value.num) > 0 ? Number(value.num) : undefined
    if (Number.isSafeInteger(value.window) && Number(value.window) > 0) {
      const window = Number(value.window)
      if (value.focused === true) focused.add(window)
      if (monitor && workspace !== undefined) locations.set(window, { workspace, monitor })
    }
    for (const field of ["nodes", "floating_nodes"]) {
      if (Array.isArray(value[field])) for (const child of value[field]) visit(child, monitor, workspace)
    }
  }
  visit(tree)
  return { locations, focused }
}

const activityOrder = { asking: 3, stopped: 2, working: 1 }

/** Preserve Mod+p's original activity/priority ordering without lifecycle exclusions. */
export function compareJumpRows(left: ListingRow, right: ListingRow): number {
  const leftID = sessionKey(left), rightID = sessionKey(right)
  return (right.activity === null ? 0 : activityOrder[right.activity]) - (left.activity === null ? 0 : activityOrder[left.activity]) ||
    right.priority - left.priority ||
    (left.activity === "stopped" && right.activity === "stopped" ? left.updatedAt - right.updatedAt : 0) ||
    (leftID < rightID ? -1 : leftID > rightID ? 1 : 0)
}

/** All consumers within this read share one desktop observation, not repeated i3/xdotool calls. */
function memoDesktop(ports: DesktopPorts): DesktopPorts {
  let snapshots: ReturnType<DesktopPorts["readSnapshots"]> | undefined
  let boot: ReturnType<DesktopPorts["readBootID"]> | undefined
  let tree: ReturnType<DesktopPorts["readTree"]> | undefined
  const processes = new Map<number, ReturnType<DesktopPorts["readProcess"]>>()
  const windows = new Map<number, ReturnType<DesktopPorts["findKittyWindows"]>>()
  return {
    now: () => ports.now(),
    readSnapshots: () => snapshots ??= ports.readSnapshots(),
    readBootID: () => boot ??= ports.readBootID(),
    readTree: () => tree ??= ports.readTree(),
    readProcess(pid) {
      if (!processes.has(pid)) processes.set(pid, ports.readProcess(pid))
      return processes.get(pid)!
    },
    findKittyWindows(pid) {
      if (!windows.has(pid)) windows.set(pid, ports.findKittyWindows(pid))
      return windows.get(pid)!
    },
  }
}

export async function jumpCandidate(options: {
  databasePath: string
  codexDatabasePath?: string
  claudeStorePath?: string
  includeClaude?: boolean
  includeCodex?: boolean
  priorityJournal?: string
  runtimeDirectory?: string
  ports?: DesktopPorts
}): Promise<JumpCandidate | undefined> {
  if (!options.ports && !options.runtimeDirectory) throw new Error("Missing tracker runtime directory")
  const ports = memoDesktop(options.ports ?? createDesktopPorts(options.runtimeDirectory!))
  const loaded = await loadListing({ ...options, ports })
  const rows = options.priorityJournal ? projectPriorityIntent(loaded, {
    databasePath: options.databasePath, codexDatabasePath: options.codexDatabasePath, claudeStorePath: options.claudeStorePath ?? defaultClaudeStorePath(), journalPath: options.priorityJournal,
  }) : projectDirectoryPriorities(loaded)
  if (!rows.length) return
  const sessions = new Map(rows.map((row) => [sessionKey(row), row]))
  const codexDatabasePath = options.codexDatabasePath ?? (rows.some((row) => clientOf(row) === "codex") ? defaultCodexDatabasePath() : undefined)
  const snapshots = (await ports.readSnapshots()).flatMap((file) => {
    const snapshot = parseSnapshot(file.content)
    if (!snapshot || !snapshot.kitty || !sessions.has(sessionKey(snapshot.observation))) return []
    if (clientOf(snapshot.observation) === "codex" && snapshot.codexDatabasePath && codexDatabasePath && resolve(snapshot.codexDatabasePath) !== resolve(codexDatabasePath)) return []
    if (clientOf(snapshot.observation) === "claude" && snapshot.claudeStorePath && resolve(snapshot.claudeStorePath) !== resolve(options.claudeStorePath ?? defaultClaudeStorePath())) return []
    return [snapshot]
  })
  if (!snapshots.length) return
  const bootID = await ports.readBootID()
  const alive = async (identity: ProcessIdentity) => {
    if (identity.bootID !== bootID) return false
    const process = await ports.readProcess(identity.pid)
    return process?.startTicks === identity.startTicks && process.state !== "Z" && process.state !== "X"
  }
  const current = (await Promise.all(snapshots.map(async (snapshot) =>
    await alive(snapshot.process) && await alive(snapshot.kitty!) ? snapshot : undefined,
  ))).filter((snapshot) => snapshot !== undefined)
  if (!current.length) return
  const { locations, focused } = jumpWindows(await ports.readTree())
  const candidates: Array<{ row: ListingRow; target: JumpCandidate }> = []
  const focusedSessions = new Set<string>()
  for (const snapshot of current) {
    const ids = [...new Set(await ports.findKittyWindows(snapshot.kitty!.pid))]
    // A PID is insufficient to choose one of several Kitty OS windows, even in the same slot.
    if (ids.length !== 1) continue
    const x11_window = ids[0]!
    const location = locations.get(x11_window)
    if (!location) continue
    if (focused.has(x11_window)) {
      focusedSessions.add(sessionKey(snapshot.observation))
      continue
    }
    const row = sessions.get(sessionKey(snapshot.observation))!
    candidates.push({ row, target: {
      sessionID: row.sessionID, ...(clientOf(row) === "codex" ? { client: "codex" as const } : {}), ...location, x11_window,
    } })
  }
  // A conversation can be open in several TUIs; exclude the focused conversation everywhere.
  const available = candidates.filter(({ row }) => !focusedSessions.has(sessionKey(row)))
  available.sort((left, right) => compareJumpRows(left.row, right.row) || left.target.x11_window - right.target.x11_window)
  return available[0]?.target
}
