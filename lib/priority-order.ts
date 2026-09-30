export interface PriorityItem { key: string; priority: number }

/** Move one place without discarding saved priority levels; the ends adjust the numeric value. */
export function planPriorityMove(rows: readonly PriorityItem[], key: string, direction: "up" | "down"): PriorityItem[] {
  if (direction !== "up" && direction !== "down") throw new Error("Dirección de prioridad inválida")
  if (new Set(rows.map((row) => row.key)).size !== rows.length || rows.some((row) =>
    typeof row.key !== "string" || !row.key || !Number.isSafeInteger(row.priority) || row.priority < 0)) {
    throw new Error("Lista de prioridades inválida")
  }
  const ordered = [...rows].sort((left, right) => right.priority - left.priority || left.key.localeCompare(right.key))
  const position = ordered.findIndex((row) => row.key === key)
  if (position < 0) throw new Error("La conversación no está en la lista de prioridades")
  const selected = ordered[position]!
  const safePriority = (priority: number) => {
    if (!Number.isSafeInteger(priority)) throw new Error("La prioridad supera el máximo entero permitido")
    return priority
  }
  if (direction === "up" && position === 0) return [{ key, priority: safePriority(selected.priority + 1) }]
  if (direction === "down" && position === ordered.length - 1) {
    return selected.priority === 0 ? [] : [{ key, priority: selected.priority - 1 }]
  }

  // Keep each existing level, raising only tied levels that need space for a strict order.
  const levels = ordered.map((row) => row.priority)
  for (let index = levels.length - 2; index >= 0; index--) {
    levels[index] = safePriority(Math.max(levels[index]!, levels[index + 1]! + 1))
  }
  const next = position + (direction === "up" ? -1 : 1)
  ;[ordered[position], ordered[next]] = [ordered[next]!, ordered[position]!]
  return ordered.flatMap((row, index) => row.priority === levels[index] ? [] : [{ key: row.key, priority: levels[index]! }])
}
