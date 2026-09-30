import { expect, test } from "bun:test"
import { isDirectoryPriority, normalizePriorityDirectory, projectDirectoryPriorities, sameDirectoryPriority, type DirectoryPriority } from "./directory-priority"

const stamp = (directory: string, revision: number, value: number): DirectoryPriority => ({ directory, revision, value })

test("directory keys are absolute lexical paths, without project or parent grouping", () => {
  expect(normalizePriorityDirectory("/project//feature/../main/")).toBe("/project/main")
  for (const directory of ["", "relative", "/project\0ignored"]) expect(() => normalizePriorityDirectory(directory)).toThrow("absoluto")
  const rows = projectDirectoryPriorities([
    { directory: "/project/main", priority: 10 }, { directory: "/project/main/", priority: 0 },
    { directory: "/project/main/sub", priority: 4 }, { directory: "/project/other", priority: 7 },
  ])
  expect(rows.map((row) => row.priority)).toEqual([10, 10, 4, 7])
})

test("legacy migration shares the highest priority across clients and organizations", () => {
  const input = [
    { directory: "/idea", client: "codex", lifecycle: "archived", priority: 8 },
    { directory: "/idea", client: "opencode", lifecycle: "open", priority: 3 },
    { directory: "/other", client: "opencode", lifecycle: "open", priority: 0 },
  ]
  expect(projectDirectoryPriorities(input).map((row) => row.priority)).toEqual([8, 8, 0])
  expect(input.map((row) => row.priority)).toEqual([8, 3, 0])
})

test("newer explicit zero overrides old high priorities and is inherited by new conversations", () => {
  const latest = stamp("/idea", 2, 0)
  const rows = projectDirectoryPriorities([
    { directory: "/idea", priority: 20 },
    { directory: "/idea", priority: 10, directoryPriority: stamp("/idea", 1, 10) },
    { directory: "/idea", priority: 0, directoryPriority: latest },
    { directory: "/idea", priority: 0 },
  ])
  expect(rows.map((row) => row.priority)).toEqual([0, 0, 0, 0])
  expect(rows[1]!.directoryPriority).toEqual(stamp("/idea", 1, 10))
  expect(rows[3]!.directoryPriority).toBeUndefined()
})

test("a moved carrier retains its old directory preference without importing it at the destination", () => {
  const rows = projectDirectoryPriorities([
    { directory: "/destination", priority: 20, directoryPriority: stamp("/original/", 3, 20) },
    { directory: "/original", priority: 0 },
    { directory: "/destination", priority: 2 },
    { directory: "/empty", priority: 30, directoryPriority: stamp("/another", 1, 30) },
  ])
  expect(rows.map((row) => row.priority)).toEqual([2, 20, 2, 0])
})

test("the newest revision is deterministic, and conflicting latest replicas are rejected", () => {
  const rows = [
    { directory: "/idea", priority: 9, directoryPriority: stamp("/idea", 1, 9) },
    { directory: "/idea", priority: 8, directoryPriority: stamp("/idea/", 1, 8) },
    { directory: "/idea", priority: 2, directoryPriority: stamp("/idea", 2, 2) },
  ]
  expect(projectDirectoryPriorities(rows).map((row) => row.priority)).toEqual([2, 2, 2])
  expect(projectDirectoryPriorities([...rows].reverse()).map((row) => row.priority)).toEqual([2, 2, 2])
  expect(() => projectDirectoryPriorities(rows.slice(0, 2))).toThrow("Conflicto")
  expect(() => projectDirectoryPriorities([...rows.slice(0, 2)].reverse())).toThrow("Conflicto")
})

test("stamps allow zero priority and safe integer revisions but reject relative paths and invalid numbers", () => {
  expect(isDirectoryPriority(stamp("/idea", 1, 0))).toBe(true)
  expect(isDirectoryPriority(stamp("/idea", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))).toBe(true)
  for (const value of [null, [], {}, stamp("relative", 1, 0), stamp("/idea\0", 1, 0),
    stamp("/idea", 0, 0), stamp("/idea", -1, 0), stamp("/idea", 1.5, 0), stamp("/idea", Infinity, 0),
    stamp("/idea", Number.MAX_SAFE_INTEGER + 1, 0), stamp("/idea", 1, -1), stamp("/idea", 1, 1.5)]) {
    expect(isDirectoryPriority(value)).toBe(false)
  }
  expect(sameDirectoryPriority(null, undefined)).toBe(true)
  expect(sameDirectoryPriority(stamp("/idea/", 1, 0), stamp("/idea", 1, 0))).toBe(true)
  expect(sameDirectoryPriority(stamp("/idea", 1, 0), stamp("/idea", 2, 0))).toBe(false)
  expect(sameDirectoryPriority(stamp("/idea", 1, 0), null)).toBe(false)
})
