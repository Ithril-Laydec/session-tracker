import { unlink } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type { RootCatalogRow } from "./catalog"
import type { Client } from "./client"
import type { Activity } from "./model"
import type { ClientBinding } from "./process-binding"
import { writeRuntimeJSON } from "./runtime"
import { notifyCatalogChange } from "./catalog-events"

export const AUTO_ARCHIVE_MARKER = "Auto-archivando..."
export function hasAutoArchiveFinal(text: unknown): boolean {
  return (
    typeof text === "string" &&
    text.trimEnd().split(/\r?\n/).at(-1) === AUTO_ARCHIVE_MARKER
  )
}
export interface AutoArchiveTurn {
  sessionID: string
  binding: ClientBinding
  activity: Activity | null
  turnID?: string
  opened?: boolean
  ended?: boolean
  closedExplicitly?: boolean
  exitIntent?: string
  pendingQuestions?: readonly unknown[]
  autoArchiveTurnID?: string
}
/** Same eligibility contract, with native roots and turn evidence supplied by each adapter. */
export function assertAutoArchiveTurn(
  client: Client,
  id: string,
  root: RootCatalogRow | undefined,
  current: AutoArchiveTurn | undefined,
  binding: ClientBinding,
  alive: boolean,
): string {
  if (
    !root ||
    root.sessionID !== id ||
    root.client !== client ||
    root.degraded ||
    !current ||
    current.sessionID !== id ||
    !isDeepStrictEqual(current.binding, binding) ||
    !current.opened ||
    current.ended ||
    current.closedExplicitly ||
    current.exitIntent ||
    !current.turnID ||
    current.activity !== "working" ||
    current.pendingQuestions?.length ||
    !alive
  ) {
    throw new Error(
      "Auto-archive requiere el turno activo de una conversación principal verificada, sin preguntas pendientes",
    )
  }
  return current.turnID
}
/** Native adapters normalize cancellation and turn identity without flattening their hook schemas. */
export function autoArchiveDecision(options: {
  pending?: string
  currentTurn?: string
  stopTurn?: string
  stop: boolean
  cancel: boolean
  final: boolean
  activity: Activity | null
  healthy: boolean
}): "preserve" | "discard" | "archive" {
  if (!options.pending || options.cancel) return "discard"
  if (
    !options.stop ||
    options.pending !== options.stopTurn ||
    options.pending !== options.currentTurn
  )
    return "preserve"
  return options.final && options.activity === "stopped" && options.healthy
    ? "archive"
    : "discard"
}
/** Durable archive, closed runtime and retired presence precede any process exit. */
export async function commitAutoArchive(options: {
  archive(): Promise<unknown> | unknown
  statePath: string
  closedRuntime: unknown
  snapshotPath: string
  directory: string
}): Promise<void> {
  await options.archive()
  await writeRuntimeJSON(options.statePath, options.closedRuntime)
  await unlink(options.snapshotPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  await notifyCatalogChange(options.directory)
}
