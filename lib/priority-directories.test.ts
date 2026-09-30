import { expect, test } from "bun:test"
import { stripVTControlCharacters } from "node:util"
import type { ListingRow } from "./listing"
import { priorityDirectoryRows } from "./priority-directories"
import { formatPriorityDirectories } from "./st-format"

const row = (sessionID: string, overrides: Partial<ListingRow> = {}): ListingRow => ({
  sessionID, schemaVersion: 1, directory: "/projects/idea", title: `Title ${sessionID}`,
  lifecycle: "open", terminal: "open", updatedAt: 10, priority: 0, lastActivityAt: null,
  activity: null, slot: null, slots: [], live: false, degraded: false, ...overrides,
})

test("grouping normalizes exact directories without merging worktrees, descendants or missing terminal intent", () => {
  const records = [
    row("oc", { priority: 10 }),
    row("codex", { directory: "/projects/idea/", priority: 10, client: "codex", lifecycle: "archived" }),
    row("child", { directory: "/projects/idea/child", lifecycle: "stashed", priority: 8 }),
    row("sibling", { directory: "/projects/other", priority: 7 }),
    row("closed", { terminal: "closed", priority: 100 }),
    row("unknown", { terminal: null, priority: 100 }),
  ]
  const groups = priorityDirectoryRows(records)
  expect(groups.map((group) => [group.directory, group.priority, group.sessions.map((row) => row.sessionID)])).toEqual([
    ["/projects/idea", 10, ["codex", "oc"]], ["/projects/idea/child", 8, ["child"]], ["/projects/other", 7, ["sibling"]],
  ])
  expect(records[1]!.directory).toBe("/projects/idea/")
})

test("directory searches retain all members and match hidden titles, clients and paths", () => {
  const records = [row("one", { title: "Última idea" }), row("two", { title: "Other", client: "codex" })]
  expect(priorityDirectoryRows(records, "ultima codex /projects")[0]?.sessions).toHaveLength(2)
  expect(priorityDirectoryRows(records, "absent")).toEqual([])
})

test("directory rendering identifies single titles, aggregate counts and both clients", () => {
  const groups = priorityDirectoryRows([row("one", { priority: 10 }), row("two", { client: "codex", priority: 10 }), row("single", { directory: "/projects/single", priority: 8 })])
  const output = formatPriorityDirectories(groups, { width: 100, interactive: true, color: true, selectedID: "/projects/idea" })
  const plain = stripVTControlCharacters(output)
  expect(plain.split("\n")).toHaveLength(3)
  expect(plain.split("\n")[0]).toContain("PRIO")
  expect(plain).toMatch(/^> 10\s+2 conversations/m)
  expect(plain).toContain("Codex+OpenCode")
  expect(plain).toContain("Title single")
  expect(output).toContain("\x1b[48;5;234m")
})

test("directory rendering remains one line at narrow widths and sanitizes hostile strings", () => {
  const groups = priorityDirectoryRows([row("hostile", {
    directory: "/project/\x1b[2Jbad\n" + "漢字🙂".repeat(15),
    title: "\x1b]2;bad-title\x07\x1b[31mTitle\n" + "漢字🙂".repeat(15), priority: 10000,
  })])
  for (const width of [1, 2, 3, 5, 7, 12, 24, 40, 80, 100]) {
    const output = formatPriorityDirectories(groups, { width, interactive: true, color: true })
    const plain = stripVTControlCharacters(output)
    expect(plain.split("\n")).toHaveLength(2)
    expect(plain).not.toContain("bad-title")
    expect(plain.isWellFormed()).toBe(true)
    for (const line of output.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width)
  }
})
