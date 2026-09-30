import { isAbsolute, resolve } from "node:path"

/** A preference belongs to this exact directory, even if its carrier session moves. */
export interface DirectoryPriority {
  directory: string
  revision: number
  value: number
}

export function normalizePriorityDirectory(directory: string): string {
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.includes("\0")) {
    throw new Error("El directorio de prioridad debe ser absoluto")
  }
  return resolve(directory)
}

export function isDirectoryPriority(value: unknown): value is DirectoryPriority {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const stamp = value as Record<string, unknown>
  return typeof stamp.directory === "string" && isAbsolute(stamp.directory) && !stamp.directory.includes("\0")
    && Number.isSafeInteger(stamp.revision) && Number(stamp.revision) >= 1
    && Number.isSafeInteger(stamp.value) && Number(stamp.value) >= 0
}

export function sameDirectoryPriority(left: DirectoryPriority | null | undefined, right: DirectoryPriority | null | undefined): boolean {
  if (!left || !right) return !left && !right
  return normalizePriorityDirectory(left.directory) === normalizePriorityDirectory(right.directory)
    && left.revision === right.revision && left.value === right.value
}

/** Resolve the complete catalog before filtering; new sessions inherit without a write. */
export function projectDirectoryPriorities<T extends {
  directory: string
  priority: number
  directoryPriority?: DirectoryPriority
}>(rows: readonly T[]): T[] {
  const preferences = new Map<string, DirectoryPriority>()
  const conflicts = new Set<string>()
  const legacy = new Map<string, number>()
  for (const row of rows) {
    const directory = normalizePriorityDirectory(row.directory)
    const stamp = row.directoryPriority
    if (stamp !== undefined) {
      if (!isDirectoryPriority(stamp)) throw new Error("Prioridad de directorio inválida")
      const source = normalizePriorityDirectory(stamp.directory)
      const previous = preferences.get(source)
      if (previous?.revision === stamp.revision && previous.value !== stamp.value) {
        conflicts.add(source)
      }
      if (!previous || stamp.revision > previous.revision) {
        preferences.set(source, stamp)
        conflicts.delete(source)
      }
      // A moved conversation cannot carry its former directory's numeric fallback.
      if (source !== directory) continue
    }
    legacy.set(directory, Math.max(legacy.get(directory) ?? 0, row.priority))
  }
  if (conflicts.size) throw new Error("Conflicto de revisiones de prioridad de directorio")
  return rows.map((row) => {
    const directory = normalizePriorityDirectory(row.directory)
    return { ...row, priority: preferences.get(directory)?.value ?? legacy.get(directory) ?? 0 }
  })
}
