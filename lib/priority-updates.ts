import {
  isDirectoryPriority,
  sameDirectoryPriority,
  type DirectoryPriority,
} from "./directory-priority"
import type { StoredTrackerState } from "./model"

export interface PriorityRow {
  sessionID: string
  priority: number
}
export interface PriorityUpdate extends PriorityRow {
  expectedPriority?: number
  directoryPriority?: DirectoryPriority
  expectedDirectoryPriority?: DirectoryPriority | null
}

/** All stores accept exactly the same recoverable cross-client priority intent. */
export function assertPriorityUpdates(
  updates: readonly PriorityUpdate[],
  message = "Lista de prioridades inválida",
): void {
  if (
    new Set(updates.map((row) => row.sessionID)).size !== updates.length ||
    updates.some(
      (row) =>
        !Number.isSafeInteger(row.priority) ||
        row.priority < 0 ||
        (row.expectedPriority !== undefined &&
          (!Number.isSafeInteger(row.expectedPriority) ||
            row.expectedPriority < 0)) ||
        (row.directoryPriority !== undefined &&
          (!isDirectoryPriority(row.directoryPriority) ||
            row.directoryPriority.value !== row.priority)) ||
        (row.expectedDirectoryPriority !== undefined &&
          row.expectedDirectoryPriority !== null &&
          !isDirectoryPriority(row.expectedDirectoryPriority)),
    )
  ) {
    throw new Error(message)
  }
}

/** A replay may see its original expected state or the exact already-committed result. */
export function priorityUpdateMatches(
  state: Pick<StoredTrackerState, "priority" | "directoryPriority"> | undefined,
  update: PriorityUpdate,
): boolean {
  const previous = state?.priority ?? 0
  const expectedStamp =
    update.expectedDirectoryPriority === undefined ||
    sameDirectoryPriority(
      state?.directoryPriority,
      update.expectedDirectoryPriority,
    )
  const expected =
    (update.expectedPriority === undefined ||
      previous === update.expectedPriority) &&
    expectedStamp
  const committed =
    previous === update.priority &&
    (update.directoryPriority === undefined
      ? expectedStamp
      : sameDirectoryPriority(
          state?.directoryPriority,
          update.directoryPriority,
        ))
  return expected || committed
}
export function priorityUpdatePatch(update: PriorityUpdate) {
  return {
    priority: update.priority,
    ...(update.directoryPriority === undefined
      ? {}
      : { directoryPriority: update.directoryPriority }),
  }
}
