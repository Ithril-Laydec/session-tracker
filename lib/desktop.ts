import { isAbsolute } from "node:path"
import type { Client } from "./client"
import { assertWorkspaceReady, slotCapacity, workspaceSlot } from "./workspace-layout"

export type Activity = "working" | "stopped" | "asking"

export type { ProcessIdentity } from "./process-binding"
import type { ProcessIdentity } from "./process-binding"

export interface DesktopSnapshot {
  schemaVersion: 1
  instanceID: string
  process: ProcessIdentity
  kitty: ProcessIdentity | null
  profile?: "personal" | "gentle-ai"
  claudeHome?: string
  claudeStorePath?: string
  codexHome?: string
  codexDatabasePath?: string
  observation: {
    sessionID: string
    client?: Client
    directory: string
    title: string
    lifecycle: "open" | "archived" | "stashed"
    terminal: "open" | "closed"
    activity: Activity | null
    observedAt: number
    error?: string
  }
}

export interface SnapshotFile {
  content: unknown
  modifiedAt: number
}

export interface DesktopPorts {
  now(): number
  readSnapshots(): Promise<readonly SnapshotFile[]>
  readBootID(): Promise<string>
  readProcess(pid: number): Promise<{ startTicks: string; state: string } | undefined>
  readTree(): Promise<unknown>
  findKittyWindows(pid: number): Promise<readonly number[]>
  watchProcesses?(processes: readonly ProcessIdentity[]): void
}

export type SlotProjection = Record<string, { activity: Activity | null; degraded: boolean }>

const priorities: Record<Activity, number> = { stopped: 1, working: 2, asking: 3 }
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function identity(value: unknown): value is ProcessIdentity {
  return object(value) && Number.isSafeInteger(value.pid) && Number(value.pid) > 0 &&
    typeof value.startTicks === "string" && /^\d+$/.test(value.startTicks) &&
    typeof value.bootID === "string" && value.bootID.length > 0
}

export function parseSnapshot(value: unknown): DesktopSnapshot | undefined {
  if (!object(value) || value.schemaVersion !== 1 || typeof value.instanceID !== "string" ||
    !(value.profile === undefined || value.profile === "personal" || value.profile === "gentle-ai") ||
    !(value.claudeHome === undefined || (typeof value.claudeHome === "string" && isAbsolute(value.claudeHome))) ||
    !(value.claudeStorePath === undefined || (typeof value.claudeStorePath === "string" && isAbsolute(value.claudeStorePath))) ||
    !(value.codexHome === undefined || (typeof value.codexHome === "string" && isAbsolute(value.codexHome))) ||
    !(value.codexDatabasePath === undefined || (typeof value.codexDatabasePath === "string" && isAbsolute(value.codexDatabasePath))) ||
    !identity(value.process) || !(value.kitty === null || identity(value.kitty)) || !object(value.observation)) return
  const observation = value.observation
  if (typeof observation.sessionID !== "string" || observation.sessionID.length === 0 ||
    !(observation.client === undefined || observation.client === "opencode" || observation.client === "codex" || observation.client === "claude") ||
    typeof observation.directory !== "string" || typeof observation.title !== "string" ||
    !(typeof observation.lifecycle === "string" && ["open", "archived", "stashed"].includes(observation.lifecycle)) ||
    !(typeof observation.terminal === "string" && ["open", "closed"].includes(observation.terminal)) ||
    !(observation.activity === null || (typeof observation.activity === "string" && ["working", "stopped", "asking"].includes(observation.activity))) ||
    typeof observation.observedAt !== "number" || !Number.isFinite(observation.observedAt) ||
    !(observation.error === undefined || typeof observation.error === "string")) return
  return value as unknown as DesktopSnapshot
}

/** /proc/PID/stat comm can contain spaces and parentheses; field 22 is starttime. */
export function parseProcessStat(stat: string): { startTicks: string; state: string } | undefined {
  const end = stat.lastIndexOf(")")
  if (end < 0) return
  const fields = stat.slice(end + 1).trim().split(/\s+/)
  const startTicks = fields[19]
  const state = fields[0]
  if (!startTicks || !/^\d+$/.test(startTicks) || !state || state.length !== 1) return
  return { startTicks, state }
}

/** Window IDs here are X11 IDs, never Kitty's internal window numbers or node.pid. */
export function windowSlots(tree: unknown): Map<number, number> {
  const result = new Map<number, number>()
  const capacity = slotCapacity()
  function visit(value: unknown, workspace?: number) {
    if (!object(value)) return
    if (value.type === "workspace") {
      workspace = Number.isInteger(value.num) && Number(value.num) > 0 ? Number(value.num) : undefined
    }
    if (workspace !== undefined && Number.isSafeInteger(value.window) && Number(value.window) > 0) {
      result.set(Number(value.window), workspaceSlot(workspace, capacity))
    }
    for (const field of ["nodes", "floating_nodes"]) {
      if (Array.isArray(value[field])) for (const child of value[field]) visit(child, workspace)
    }
  }
  visit(tree)
  return result
}

/** Observations remain valid until changed or their process exits; no heartbeat is required. */
export async function queryDesktop(ports: DesktopPorts): Promise<SlotProjection> {
  assertWorkspaceReady()
  const files = await ports.readSnapshots()
  const snapshots = files.flatMap((file) => {
    const snapshot = parseSnapshot(file.content)
    if (!snapshot || snapshot.observation.terminal !== "open" || snapshot.observation.lifecycle !== "open" || !snapshot.kitty) return []
    return [snapshot]
  })
  if (!snapshots.length) { ports.watchProcesses?.([]); return {} }
  const [bootID, tree] = await Promise.all([ports.readBootID(), ports.readTree()])
  const locations = windowSlots(tree)
  const processes = new Map<number, ReturnType<DesktopPorts["readProcess"]>>()
  const windows = new Map<number, ReturnType<DesktopPorts["findKittyWindows"]>>()
  const alive = async (process: ProcessIdentity) => {
    if (process.bootID !== bootID) return false
    let read = processes.get(process.pid)
    if (!read) {
      read = ports.readProcess(process.pid)
      processes.set(process.pid, read)
    }
    const current = await read
    return current?.startTicks === process.startTicks && current.state !== "Z" && current.state !== "X"
  }
  const result: SlotProjection = {}
  const current = (await Promise.all(snapshots.map(async (snapshot) =>
    await alive(snapshot.process) && await alive(snapshot.kitty!) ? snapshot : undefined,
  ))).filter((snapshot) => snapshot !== undefined)
  const identities = new Map<number, ProcessIdentity>()
  for (const snapshot of current) {
    identities.set(snapshot.process.pid, snapshot.process)
    identities.set(snapshot.kitty!.pid, snapshot.kitty!)
  }
  ports.watchProcesses?.([...identities.values()])
  for (const snapshot of current) {
    const kitty = snapshot.kitty!
    let read = windows.get(kitty.pid)
    if (!read) {
      read = ports.findKittyWindows(kitty.pid)
      windows.set(kitty.pid, read)
    }
    const slots = new Set((await read).flatMap((id) => locations.has(id) ? [locations.get(id)!] : []))
    // A single Kitty process can own multiple OS windows. PID alone cannot choose between slots.
    if (slots.size !== 1) continue
    const slot = String([...slots][0])
    const activity = snapshot.observation.activity
    const previous = result[slot] ?? { activity: null, degraded: false }
    result[slot] = {
      activity: activity !== null && (previous.activity === null || priorities[activity] > priorities[previous.activity])
        ? activity : previous.activity,
      degraded: previous.degraded || activity === null || snapshot.observation.error !== undefined,
    }
  }
  assertWorkspaceReady()
  return result
}

/** Start immediately, and collapse changes received during a query into one follow-up. */
export function createRefreshScheduler(
  refresh: () => Promise<void>,
  onError: (error: unknown) => void,
) {
  let running = false
  let pending = false
  let disposed = false
  async function run() {
    if (disposed) return
    if (running) { pending = true; return }
    running = true
    try { await refresh() } catch (error) { if (!disposed) onError(error) }
    finally {
      running = false
      if (pending && !disposed) { pending = false; void run() }
    }
  }
  return {
    request() {
      if (disposed) return
      void run()
    },
    dispose() {
      disposed = true
      pending = false
    },
  }
}
