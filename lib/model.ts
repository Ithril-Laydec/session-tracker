import { activityWithPending } from "./activity"
import type { Client } from "./client"
import { isDirectoryPriority, type DirectoryPriority } from "./directory-priority"

export const METADATA_KEY = "ithril.session-tracker-v2"
export type Lifecycle = "open" | "archived" | "stashed"
export type Activity = "working" | "stopped" | "asking"
export interface TrackerState {
  schemaVersion: 1
  sessionID: string
  lifecycle: Lifecycle
  /** Durable intent: only an explicit quit closes this, never process liveness. */
  terminal: "open" | "closed"
  priority?: number
  directoryPriority?: DirectoryPriority
}
export interface StoredTrackerState extends Omit<TrackerState, "terminal"> { terminal?: TrackerState["terminal"] }
export interface SourceSession {
  id: string
  parentID?: string
  directory: string
  title: string
  metadata?: Record<string, unknown>
  time?: { archived?: number }
}
export interface LiveSnapshot {
  statuses: Record<string, { type: "idle" | "busy" | "retry" }>
  permissions: Array<{ sessionID: string }>
  questions: Array<{ sessionID: string }>
}
export interface SessionSource {
  get(sessionID: string): Promise<SourceSession>
  updateMetadata(sessionID: string, metadata: Record<string, unknown>): Promise<void>
  live(): Promise<LiveSnapshot>
}
export interface Observation {
  client?: Client
  sessionID: string
  directory: string
  title: string
  lifecycle: Lifecycle
  terminal: "open" | "closed"
  /** null means a failed observation, not a fourth activity state. */
  activity: Activity | null
  observedAt: number
  error?: string
}
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
export function isLifecycle(value: unknown): value is Lifecycle {
  return value === "open" || value === "archived" || value === "stashed"
}
export function assertRoot(session: SourceSession): void {
  if (session.parentID) throw new Error("Only root conversations can be tracked")
}
export function readStoredState(session: SourceSession): StoredTrackerState | undefined {
  assertRoot(session)
  const raw = session.metadata?.[METADATA_KEY]
  if (raw === undefined) return undefined
  if (!record(raw)) throw new Error("Invalid tracker metadata")
  // OpenCode copies metadata when forking. A new conversation must not inherit an open terminal.
  if (typeof raw.sessionID === "string" && raw.sessionID !== session.id) return undefined
  if (raw.schemaVersion !== 1 || raw.sessionID !== session.id || !isLifecycle(raw.lifecycle)
    || (raw.terminal !== undefined && raw.terminal !== "open" && raw.terminal !== "closed")
    || (raw.priority !== undefined && (!Number.isSafeInteger(raw.priority) || (raw.priority as number) < 0))
    || (raw.directoryPriority !== undefined && !isDirectoryPriority(raw.directoryPriority))) {
    throw new Error("Unsupported or invalid tracker metadata")
  }
  return {
    schemaVersion: 1, sessionID: session.id, lifecycle: raw.lifecycle,
    ...(raw.terminal === undefined ? {} : { terminal: raw.terminal }),
    ...(raw.priority === undefined ? {} : { priority: raw.priority as number }),
    ...(raw.directoryPriority === undefined ? {} : { directoryPriority: raw.directoryPriority as DirectoryPriority }),
  }
}
export function readState(session: SourceSession): TrackerState {
  const stored = readStoredState(session)
  return {
    schemaVersion: 1, sessionID: session.id,
    lifecycle: session.time?.archived === undefined ? "open" : "archived",
    ...stored, terminal: stored?.terminal ?? "closed",
  }
}
export function activityFor(sessionID: string, live: LiveSnapshot): Activity {
  const pending = live.permissions.some(request => request.sessionID === sessionID)
    || live.questions.some(request => request.sessionID === sessionID)
  const status = live.statuses[sessionID]?.type ?? "idle"
  return activityWithPending(status === "busy" || status === "retry" ? "working" : "stopped", pending)!
}
