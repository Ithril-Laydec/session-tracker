export interface PriorityItem { key: string; priority: number }

/** Adjust only the selected priority by one, preserving other values, ties and gaps. */
export function planPriorityMove(rows: readonly PriorityItem[], key: string, direction: "up" | "down"): PriorityItem[] {
  if (direction !== "up" && direction !== "down") throw new Error("Dirección de prioridad inválida")
  if (new Set(rows.map((row) => row.key)).size !== rows.length || rows.some((row) =>
    typeof row.key !== "string" || !row.key || !Number.isSafeInteger(row.priority) || row.priority < 0)) {
    throw new Error("Lista de prioridades inválida")
  }
  const selected = rows.find((row) => row.key === key)
  if (!selected) throw new Error("La conversación no está en la lista de prioridades")
  if (direction === "down" && selected.priority === 0) return []
  const priority = selected.priority + (direction === "up" ? 1 : -1)
  if (!Number.isSafeInteger(priority)) throw new Error("La prioridad supera el máximo entero permitido")
  return [{ key, priority }]
}
