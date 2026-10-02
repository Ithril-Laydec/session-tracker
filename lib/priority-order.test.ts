import { expect, test } from "bun:test"
import { planPriorityMove, type PriorityItem } from "./priority-order"

function apply(rows: readonly PriorityItem[], key: string, direction: "up" | "down"): PriorityItem[] {
  const changes = new Map(planPriorityMove(rows, key, direction).map((row) => [row.key, row.priority]))
  return rows.map((row) => ({ ...row, priority: changes.get(row.key) ?? row.priority }))
}

test("five conversations can give their first conversation priority ten before another arrives with eight", () => {
  let rows = [4, 3, 2, 1, 0].map((priority, index) => ({ key: `session-${index}`, priority }))
  for (let count = 0; count < 6; count++) rows = apply(rows, "session-0", "up")
  expect(rows.map((row) => row.priority)).toEqual([10, 3, 2, 1, 0])
  rows.push({ key: "arriving", priority: 8 })
  expect([...rows].sort((left, right) => right.priority - left.priority).slice(0, 2)).toEqual([
    { key: "session-0", priority: 10 }, { key: "arriving", priority: 8 },
  ])
})

test("a priority can stop inside a gap without swapping or changing other priorities", () => {
  const rows = [{ key: "top", priority: 9 }, { key: "selected", priority: 5 }, { key: "bottom", priority: 0 }]
  expect(planPriorityMove(rows, "selected", "up")).toEqual([{ key: "selected", priority: 6 }])
  const middle = apply(apply(rows, "selected", "up"), "selected", "up")
  expect(middle).toEqual([
    { key: "top", priority: 9 }, { key: "selected", priority: 7 }, { key: "bottom", priority: 0 },
  ])
  expect(apply(middle, "selected", "down")).toEqual([
    { key: "top", priority: 9 }, { key: "selected", priority: 6 }, { key: "bottom", priority: 0 },
  ])
})

test("changing a tied priority never normalizes or changes any other priority", () => {
  const rows = [{ key: "a", priority: 0 }, { key: "b", priority: 0 }, { key: "c", priority: 0 }]
  expect(planPriorityMove(rows, "c", "up")).toEqual([{ key: "c", priority: 1 }])
  const moved = apply(rows, "c", "up")
  expect(planPriorityMove(moved, "b", "down")).toEqual([])
  expect(planPriorityMove(moved, "a", "up")).toEqual([{ key: "a", priority: 1 }])
  expect(apply(moved, "a", "up")).toEqual([
    { key: "a", priority: 1 }, { key: "b", priority: 0 }, { key: "c", priority: 1 },
  ])
})

test("incrementing through a tie and decrementing the highest priority leave the neighbor unchanged", () => {
  let rows = [{ key: "selected", priority: 8 }, { key: "neighbor", priority: 9 }]
  rows = apply(rows, "selected", "up")
  expect(rows.map((row) => row.priority)).toEqual([9, 9])
  rows = apply(rows, "selected", "up")
  expect(rows.map((row) => row.priority)).toEqual([10, 9])
  rows = apply(rows, "selected", "down")
  expect(rows.map((row) => row.priority)).toEqual([9, 9])
})

test("ties below a high priority do not renumber that high priority", () => {
  const rows = [{ key: "top", priority: 10 }, { key: "a", priority: 0 }, { key: "b", priority: 0 }]
  expect(planPriorityMove(rows, "b", "up")).toEqual([{ key: "b", priority: 1 }])
})

test("the first conversation increments independently even when lower conversations are tied", () => {
  const rows = [{ key: "a", priority: 0 }, { key: "b", priority: 0 }, { key: "c", priority: 0 }]
  expect(planPriorityMove(rows, "a", "up")).toEqual([{ key: "a", priority: 1 }])
})

test("a single conversation can increase and decrease its priority without going below zero", () => {
  let rows = [{ key: "only", priority: 0 }]
  for (let count = 0; count < 10; count++) rows = apply(rows, "only", "up")
  expect(rows).toEqual([{ key: "only", priority: 10 }])
  for (let count = 0; count < 10; count++) rows = apply(rows, "only", "down")
  expect(rows).toEqual([{ key: "only", priority: 0 }])
  expect(planPriorityMove(rows, "only", "down")).toEqual([])
})

test("the last conversation can decrease its saved level without changing any other level", () => {
  const rows = [{ key: "top", priority: 10 }, { key: "bottom", priority: 8 }]
  expect(planPriorityMove(rows, "bottom", "down")).toEqual([{ key: "bottom", priority: 7 }])
})

test("selection uses global client keys without sorting or mutating the caller's rows", () => {
  const rows = Object.freeze([
    Object.freeze({ key: "opencode:same", priority: 0 }), Object.freeze({ key: "codex:same", priority: 0 }),
  ])
  expect(planPriorityMove(rows, "opencode:same", "up")).toEqual([{ key: "opencode:same", priority: 1 }])
  expect(rows).toEqual([{ key: "opencode:same", priority: 0 }, { key: "codex:same", priority: 0 }])
})

test("invalid lists, unknown selections and invalid directions fail before producing changes", () => {
  for (const priority of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => planPriorityMove([{ key: "a", priority }], "a", "up")).toThrow("inválida")
  }
  expect(() => planPriorityMove([{ key: "a", priority: 0 }, { key: "a", priority: 0 }], "a", "up")).toThrow("inválida")
  expect(() => planPriorityMove([{ key: "", priority: 0 }], "", "up")).toThrow("inválida")
  expect(() => planPriorityMove([], "missing", "up")).toThrow("no está")
  expect(() => planPriorityMove([{ key: "a", priority: 0 }], "missing", "up")).toThrow("no está")
  expect(() => planPriorityMove([{ key: "a", priority: 0 }], "a", "left" as "up")).toThrow("Dirección")
})

test("overflow on increment fails without mutating any rows; unrelated high priorities do not block changes", () => {
  const rows = [{ key: "a", priority: Number.MAX_SAFE_INTEGER }, { key: "b", priority: Number.MAX_SAFE_INTEGER }]
  const original = structuredClone(rows)
  expect(() => planPriorityMove(rows, "a", "up")).toThrow("máximo entero")
  expect(() => planPriorityMove(rows, "b", "up")).toThrow("máximo entero")
  expect(rows).toEqual(original)
  expect(planPriorityMove([rows[0]!], "a", "down")).toEqual([{ key: "a", priority: Number.MAX_SAFE_INTEGER - 1 }])
  expect(planPriorityMove([...rows, { key: "c", priority: 5 }], "c", "up")).toEqual([{ key: "c", priority: 6 }])
  expect(planPriorityMove(rows, "b", "down")).toEqual([{ key: "b", priority: Number.MAX_SAFE_INTEGER - 1 }])
})
