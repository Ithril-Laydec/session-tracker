import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { homedir } from "node:os"

const sharedLayout = fileURLToPath(new URL("../../../../system/wm/workspace-layout.json", import.meta.url))
const maxWorkspaceNumber = 2_147_483_647

export const runtimeLayoutFile = (env: NodeJS.ProcessEnv = process.env) =>
  join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local/state"), "dotfiles/workspace-layout.json")

/** Standalone installs retain the same default; an explicit configuration must be valid. */
export function slotCapacity(env: NodeJS.ProcessEnv = process.env, read: (path: string) => string = (path) => readFileSync(path, "utf8")): number {
  if (env.WS_SLOT_CAPACITY !== undefined) {
    if (!/^[1-9]\d*$/.test(env.WS_SLOT_CAPACITY) || Number(env.WS_SLOT_CAPACITY) > 100) throw new Error("Invalid WS_SLOT_CAPACITY")
    return Number(env.WS_SLOT_CAPACITY)
  }
  let text: string
  if (env.WORKSPACE_LAYOUT_FILE === undefined) {
    try { return parseCapacity(read(runtimeLayoutFile(env))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
  }
  try { text = read(env.WORKSPACE_LAYOUT_FILE ?? sharedLayout) }
  catch (error) {
    if (env.WORKSPACE_LAYOUT_FILE === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return 100
    throw error
  }
  return parseCapacity(text)
}

function parseCapacity(text: string): number {
  const value = JSON.parse(text)
  if (value?.schemaVersion !== 1 || !Number.isInteger(value.slotsPerMonitor) || value.slotsPerMonitor < 1 || value.slotsPerMonitor > 100) {
    throw new Error("Invalid workspace layout")
  }
  return value.slotsPerMonitor
}

export const validSlot = (slot: unknown, capacity = slotCapacity()): slot is number =>
  Number.isInteger(slot) && Number(slot) >= 1 && Number(slot) <= capacity

export function workspaceSlot(workspace: number, capacity = slotCapacity()): number {
  if (!Number.isSafeInteger(workspace) || workspace < 1 || workspace > maxWorkspaceNumber) throw new Error("Invalid workspace number")
  return (workspace - 1) % capacity + 1
}

export function workspaceNumber(monitorIndex: number, slot: number, capacity = slotCapacity()): number {
  if (!Number.isSafeInteger(monitorIndex) || monitorIndex < 0 || !validSlot(slot, capacity)) throw new Error("Invalid workspace placement")
  const number = monitorIndex * capacity + slot
  if (!Number.isSafeInteger(number) || number > maxWorkspaceNumber) throw new Error("Invalid workspace number")
  return number
}

export const migrationMarkerPath = (env: NodeJS.ProcessEnv = process.env) => env.WORKSPACE_MIGRATION_MARKER
  ?? join(env.XDG_RUNTIME_DIR ?? "/tmp", `dotfiles-workspace-migration-${process.getuid?.() ?? 0}.json`)

export const workspaceMigrationInProgress = (env: NodeJS.ProcessEnv = process.env) => existsSync(migrationMarkerPath(env))

export class WorkspaceMigrationInProgress extends Error {
  constructor() { super("Workspace migration in progress; saved positions are protected") }
}

export function assertWorkspaceReady(env: NodeJS.ProcessEnv = process.env): void {
  if (workspaceMigrationInProgress(env)) throw new WorkspaceMigrationInProgress()
}
