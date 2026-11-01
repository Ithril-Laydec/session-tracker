import { isLifecycle, type Lifecycle, type TrackerState } from "./model"

export type ExitIntent = "archived" | "stashed" | "keep"
export type TerminalPatch = Pick<TrackerState, "terminal"> &
  Partial<Pick<TrackerState, "lifecycle">>
const cycle: Record<Lifecycle, Lifecycle> = {
  open: "archived",
  archived: "stashed",
  stashed: "open",
}

export function nextLifecycle(lifecycle: Lifecycle): Lifecycle {
  return cycle[lifecycle]
}
export function isExitIntent(value: unknown): value is ExitIntent {
  return value === "archived" || value === "stashed" || value === "keep"
}
/** Opening establishes recovery intent; only a confirmed interaction reactivates organization. */
export function openTerminalPatch(interaction = false): TerminalPatch {
  return { terminal: "open", ...(interaction ? { lifecycle: "open" } : {}) }
}
export function closeTerminalPatch(lifecycle?: Lifecycle): TerminalPatch {
  if (lifecycle !== undefined && !isLifecycle(lifecycle))
    throw new Error("Invalid lifecycle")
  return {
    terminal: "closed",
    ...(lifecycle === undefined ? {} : { lifecycle }),
  }
}
/** Keep deliberately preserves organization and recovery intent. */
export function exitIntentPatch(intent: ExitIntent): TerminalPatch {
  if (!isExitIntent(intent)) throw new Error("Intención de salida no válida")
  return intent === "keep" ? openTerminalPatch() : closeTerminalPatch(intent)
}
/** Native clients decide when this syntax is local, before their hook reactivation logic. */
export function isLocalTrackerCommand(prompt: unknown): boolean {
  return (
    typeof prompt === "string" &&
    /^\/(?:archive|stash|keep)\s*$/.test(prompt.trim())
  )
}
