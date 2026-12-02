import { describe, expect, test } from "bun:test"
import { stripVTControlCharacters } from "node:util"
import { formatListing, runListingUI, terminalText, formatActivityTime, compactPath, type ListingUIOptions, type UIKey } from "./st-ui"
import type { ListingRow } from "./listing"
import { formatPriorityDirectories } from "./st-format"
import { priorityDirectoryRows } from "./priority-directories"

const row = (id: string, overrides: Partial<ListingRow> = {}): ListingRow => ({
  sessionID: id, schemaVersion: 1, directory: "/projects/one", title: `Title ${id}`,
  lifecycle: "open", terminal: "open", updatedAt: 10, priority: 0, lastActivityAt: null, activity: null, slot: null, slots: [], live: false, degraded: false,
  ...overrides,
})

test("Codex titles keep their identity color across selection, rename, archive and priority views", () => {
  const session = row("00000000-0000-0000-0000-000000000001", { client: "codex", title: "Original" })
  const color = "\x1b[38;2;148;226;213m"
  expect(formatListing([session], { color: true })).toContain(color + "Original")
  expect(formatListing([{ ...session, title: "Renamed" }], {
    color: true, selectedID: `codex:${session.sessionID}`,
  })).toContain(color + "Renamed")
  expect(formatListing([{ ...session, lifecycle: "archived" }], { color: true }))
    .toContain("\x1b[2;38;2;148;226;213mOriginal")
  expect(formatPriorityDirectories(priorityDirectoryRows([session]), { color: true })).toContain(color + "Original")
  const plain = formatListing([session], { color: false })
  expect(plain).not.toContain("\x1b")
  expect(formatListing([{ ...session, client: "opencode" }], { color: true })).toContain("\x1b[37mOriginal")
})

test("local Codex sessions appear as Local in both session and priority views", () => {
  const local = row("local", { client: "codex", localProvider: "ollama", localModel: "qwen3:14b" })
  expect(formatListing([local], { color: false }).split("\n")[1]!.trimEnd()).toEndWith("Local")
  expect(formatPriorityDirectories(priorityDirectoryRows([local]), { color: false }).split("\n")[1]!.trimEnd()).toEndWith("Local")
  expect(formatListing([local], { color: true })).toMatch(/\x1b\[38;2;249;226;175mLocal\s+\x1b\[0m/)
})

function input() {
  const queued: IteratorResult<UIKey>[] = []
  let waiting: ((value: IteratorResult<UIKey>) => void) | undefined
  let returned = false
  const deliver = (value: IteratorResult<UIKey>) => {
    if (waiting) { const resolve = waiting; waiting = undefined; resolve(value) }
    else queued.push(value)
  }
  return {
    send: (...keys: UIKey[]) => keys.forEach((value) => deliver({ value, done: false })),
    end: () => deliver({ value: undefined, done: true }),
    get returned() { return returned },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => queued.length ? Promise.resolve(queued.shift()!) : new Promise<IteratorResult<UIKey>>((resolve) => { waiting = resolve }),
          return: () => { returned = true; deliver({ value: undefined, done: true }); return Promise.resolve({ value: undefined, done: true as const }) },
        }
      },
    },
  }
}

function harness(initial: ListingRow[], overrides: Partial<ListingUIOptions> = {}) {
  const keys = input()
  let current = initial
  let entered = 0
  let exited = 0
  let loads = 0
  let unsubscribed = 0
  let update: () => void = () => {}
  const frames: string[] = []
  const watchers: { predicate: (text: string) => boolean; resolve: () => void }[] = []
  const options: ListingUIOptions = {
    cwd: "/projects/one",
    load: async () => { loads++; return current },
    keys: keys.stream,
    terminal: {
      enter: () => { entered++ }, exit: () => { exited++ }, columns: () => 100, rows: () => 16,
      render: (text) => {
        const plain = stripVTControlCharacters(text)
        frames.push(plain)
        for (let index = watchers.length - 1; index >= 0; index--) {
          const watcher = watchers[index]!
          if (watcher.predicate(plain)) { watchers.splice(index, 1); watcher.resolve() }
        }
      },
    },
    subscribe: (refresh) => { update = refresh; return () => { unsubscribed++ } },
    ...overrides,
  }
  return {
    keys, options, frames,
    get last() { return frames.at(-1) ?? "" },
    get entered() { return entered }, get exited() { return exited }, get loads() { return loads }, get unsubscribed() { return unsubscribed },
    replace: (next: ListingRow[]) => { current = next; update() },
    update: () => update(),
    frame: (predicate: (text: string) => boolean) => {
      if (frames.length && predicate(frames.at(-1)!)) return Promise.resolve()
      return new Promise<void>((resolve) => watchers.push({ predicate, resolve }))
    },
    ready: () => {
      const predicate = (text: string) => !text.toLowerCase().includes("loading")
      if (frames.length && predicate(frames.at(-1)!)) return Promise.resolve()
      return new Promise<void>((resolve) => watchers.push({ predicate, resolve }))
    },
  }
}

describe("st table", () => {
  test("keeps lifecycle, terminal intent and unavailable activity separate", () => {
    const output = formatListing([row("one", { lifecycle: "stashed", terminal: "open", title: "Retained after outage", slot: 2, slots: [2] })])
    expect(output.split("\n")[0]!.trim().split(/\s+/).slice(0, 3)).toEqual(["A", "T", "STATE"])
    expect(output).toContain("stash")
    expect(output.split("\n")[1]).toMatch(/^  ●\s+stash/)
    expect(output).not.toContain("■")
    expect(output).not.toContain("SLOT")
    for (const [activity, terminal, activityIcon, terminalIcon] of [
      ["working", "open", "▶", "●"], ["stopped", "closed", "■", ""],
      ["asking", "open", "?", "●"], [null, null, "", ""],
    ] as const) {
      const line = formatListing([row("icons", { lifecycle: "stashed", activity, terminal })]).split("\n")[1]!
      expect(line.slice(0, 4)).toBe(`${activityIcon || " "} ${terminalIcon || " "} `)
      expect(line.slice(4).trimStart().split(/\s+/)[0]).toBe("stash")
    }
  })

  test("sanitizes database terminal escapes and truncates by display columns", () => {
    const title = "\x1b]2;do-not-set-title\x07\x1b[31m漢字🙂".repeat(20) + "\nnew\rline\u202eevil"
    const output = formatListing([row("\x1b[2J", { title, directory: "/tmp/\x1b[2Jevil\nfolder", activity: "working" })], { width: 62 })
    expect(output).not.toContain("\x1b")
    expect(output).not.toContain("do-not-set-title")
    expect(output.split("\n")).toHaveLength(2)
    expect(output.isWellFormed()).toBe(true)
    expect(output).not.toContain("\ufffd")
    for (const line of output.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(62)
    expect(terminalText("a\u202eb\u0000c")).toBe("a b c")
  })

  test("also fits narrow terminals", () => {
    for (const width of [1, 7, 24, 40, 80]) {
      for (const line of formatListing([row("one")], { width, color: true }).split("\n")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  test("keeps one line per session and truncates title and project from the right as width changes", () => {
    for (const width of [40, 60, 100]) {
      const output = formatListing([row("one", {
        title: "Fix search results", activity: "working", lifecycle: "stashed", terminal: "closed", slot: 10, slots: [10],
      })], { width, interactive: true, color: true, selectedID: "one" })
      const text = stripVTControlCharacters(output)
      expect(text.split("\n")[1]).toMatch(/^> ▶ {3,}stash/)
      expect(text).toContain(width >= 100 ? "Fix search results" : "Fix ")
      expect(text.split("\n")[1]!.trimEnd()).toEndWith("OpenCode")
      if (width < 100) expect(text).toContain("...")
      expect(text).not.toContain("SLOT")
      expect(text).not.toContain("10")
      for (const line of output.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width)
      expect(text.split("\n")).toHaveLength(2)
    }
    const output = formatListing([row("long", {
      title: "TitleStart " + "漢字🙂".repeat(20) + " TitleEnd",
      directory: "/PathStart/" + "漢字🙂".repeat(20) + "/PathEnd",
    })], { width: 100 })
    expect(output).toContain("TitleStart")
    expect(output).toContain("/PathStart/")
    expect(output).not.toContain("TitleEnd")
    expect(output).not.toContain("PathEnd")
    expect(output.match(/\.\.\./g)).toHaveLength(2)
    expect(output.isWellFormed()).toBe(true)
    for (const line of output.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(100)
  })

  test("empty-list help survives a narrow terminal", () => {
    const output = formatListing([], { width: 40, interactive: true })
    expect(output).toContain("No sessions match this view.")
    expect(output).toContain("a: show all projects")
    expect(formatListing([], { width: 40 })).toContain("Use --all for all projects.")
  })

  test("formats actual activity time like the original selector and keeps unknown dates unknown", () => {
    const now = new Date(2026, 8, 23, 16, 30).getTime()
    expect(formatActivityTime(null, now)).toBe("—")
    expect(formatActivityTime(new Date(2026, 8, 23, 16, 30).getTime(), now)).toBe("16:30 (just now)")
    expect(formatActivityTime(new Date(2026, 8, 23, 16, 10).getTime(), now)).toBe("16:10 (20m ago)")
    expect(formatActivityTime(new Date(2026, 8, 23, 14, 30).getTime(), now)).toBe("14:30 (2h ago)")
    expect(formatActivityTime(new Date(2026, 8, 22, 14, 30).getTime(), now)).toBe("Yesterday 14:30")
    expect(formatActivityTime(new Date(2026, 8, 21, 14, 30).getTime(), now)).toBe("Mon 14:30")
    expect(formatActivityTime(new Date(2026, 0, 12, 14, 30).getTime(), now)).toBe("Jan 12")
    expect(formatActivityTime(new Date(2025, 0, 12, 14, 30).getTime(), now)).toBe("Jan 12, 2025")
    const output = formatListing([row("date", { lastActivityAt: now, updatedAt: 0 })], { now })
    expect(output).toContain("16:30 (just now)")
  })

  test("selected backgrounds retain organization colors and highlight the current project", () => {
    const rows = [row("open"), row("archived", { lifecycle: "archived" }), row("stash", { lifecycle: "stashed" })]
    const output = formatListing(rows, { color: true, selectedID: "stash", cwd: "/projects/one" })
    expect(output).toContain("\x1b[32m  open")
    expect(output).toContain("\x1b[2marchived")
    expect(output).toContain("\x1b[34m stash")
    expect(output).toContain("\x1b[48;5;234m")
    expect(output).not.toContain("\x1b[7m")
    expect(output).toContain("\x1b[1;36m/projects/one")
    const text = stripVTControlCharacters(output)
    expect(text).toContain("── archived")
    expect(text).toContain("── stash")
    expect(text).not.toContain("stashed")
    expect(compactPath("/home/example/project", "/home/example")).toBe("~/project")
    expect(compactPath("/home/example-two", "/home/example")).toBe("/home/example-two")
  })
})

describe("st interaction", () => {
  test("empty Codex sessions are hidden and appear after interaction refresh without inflating counts", async () => {
    const empty = row("empty", { client: "codex", empty: true, title: "Unstarted Codex" })
    const app = harness([empty, row("visible", { title: "Visible OpenCode" })])
    const result = runListingUI(app.options)
    await app.ready()
    expect(app.last).not.toContain("Unstarted Codex")
    expect(app.last).toContain("1 session")
    app.replace([{ ...empty, empty: undefined, title: "Started Codex" }, row("visible", { title: "Visible OpenCode" })])
    await app.frame((frame) => frame.includes("Started Codex") && frame.includes("2 sessions"))
    app.keys.send("q")
    await result
  })

  test("empty view counts exclude hidden Codex sessions while restore displays them", async () => {
    const empty = row("empty", { client: "codex", empty: true, title: "Unstarted Codex" })
    const app = harness([empty, row("outside", { directory: "/another/project" })])
    const result = runListingUI(app.options)
    await app.ready()
    expect(app.last).not.toContain("Unstarted Codex")
    expect(app.last).toContain("a: show 1 across all projects")
    app.keys.send("q")
    await result

    const onlyEmpty = harness([empty])
    const onlyEmptyResult = runListingUI(onlyEmpty.options)
    await onlyEmpty.ready()
    expect(onlyEmpty.last).toContain("0 sessions")
    expect(onlyEmpty.last).not.toContain("a: show")
    expect(onlyEmpty.last).not.toContain("No conversations in this database.")
    onlyEmpty.keys.send("q")
    await onlyEmptyResult

    const restore = harness([empty], { restore: true })
    const restoreResult = runListingUI(restore.options)
    await restore.ready()
    expect(restore.last).toContain("Unstarted Codex")
    expect(restore.last).toContain("1 session")
    restore.keys.send("enter")
    expect(await restoreResult).toMatchObject({ sessionID: "empty", client: "codex" })
  })

  test("priorities and directory drilldown retain hidden Codex terminal intent and complete mutation input", async () => {
    const records = [
      row("empty", { client: "codex", empty: true, title: "Unstarted Codex" }),
      row("visible", { title: "Visible OpenCode" }),
    ]
    const changes: { directory: string; rows: readonly ListingRow[] }[] = []
    const app = harness(records, { adjustPriority: async (directory, _direction, rows) => { changes.push({ directory, rows }) } })
    const result = runListingUI(app.options)
    await app.ready()
    expect(app.last).not.toContain("Unstarted Codex")
    app.keys.send("p")
    await app.frame((frame) => frame.includes("1 directory"))
    app.keys.send("alt-up")
    await app.frame((frame) => changes.length === 1 && !frame.includes("saving") && !frame.includes("loading"))
    expect(changes[0]!.directory).toBe("/projects/one")
    expect(changes[0]!.rows.map((row) => row.sessionID).sort()).toEqual(["empty", "visible"])
    app.keys.send("enter")
    await app.frame((frame) => frame.includes("Unstarted Codex") && frame.includes("2 sessions"))
    app.keys.send("enter")
    expect(await result).toMatchObject({ sessionID: "empty", client: "codex" })
  })

  test("same native IDs in different clients keep independent selection and Tab grouping", async () => {
    const records = [row("same", { title: "OpenCode root", updatedAt: 20 }), row("same", { client: "codex", title: "Codex root", updatedAt: 10 })]
    const calls: string[] = []
    const app = harness(records, { cycleLifecycle: async (key) => { calls.push(key); records[1]!.lifecycle = "archived" } })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("down", "tab")
    await app.frame((frame) => frame.includes("archived") && !frame.includes("saving"))
    expect(calls).toEqual(["codex:same"])
    expect(app.last.indexOf("OpenCode root")).toBeLessThan(app.last.indexOf("Codex root"))
    app.keys.send("enter")
    expect(await result).toEqual({ sessionID: "same", client: "codex", directory: "/projects/one" })
  })

  test("Codex open-here resumes in the current directory and lets Codex adopt it", async () => {
    const app = harness([row("codex-root", { client: "codex", directory: "/projects/one/removed-worktree" })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("o")
    expect(await result).toEqual({ sessionID: "codex-root", client: "codex", directory: "/projects/one", moveDirectory: true })
  })

  test("Claude move shortcut explains the limitation and keeps the selector usable", async () => {
    const app = harness([row("claude-root", { client: "claude" })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("o")
    await app.frame((frame) => frame.includes("Claude no permite"))
    expect(app.exited).toBe(0)
    app.keys.send("enter")
    expect(await result).toEqual({ sessionID: "claude-root", client: "claude", directory: "/projects/one" })
  })

  test("initial loading does not claim the database or view is empty", async () => {
    let resolve!: (rows: ListingRow[]) => void
    const app = harness([], { load: () => new Promise<ListingRow[]>((done) => { resolve = done }) })
    const result = runListingUI(app.options)
    await app.frame((frame) => frame.includes("Loading sessions…"))
    expect(app.last).not.toContain("0 sessions")
    expect(app.last).not.toContain("No sessions")
    expect(app.last).not.toContain("No conversations")
    await Promise.resolve()
    resolve([row("loaded")])
    await app.ready()
    expect(app.last).toContain("1 session")
    expect(app.last).toContain("Title loaded")
    expect(app.last.split("\n")[0]).toContain("Sessions for /projects/one")
    expect(app.last.indexOf("Tab")).toBeLessThan(app.last.indexOf("Title loaded"))
    expect(app.last).not.toContain("ACTIVITY")
    expect(app.last).not.toContain("loaded ·")
    expect(app.last.split("\n").at(-1)).toBe("1 session")
    app.keys.send("q")
    await result
  })

  test("a narrow empty view distinguishes scope filtering from an empty catalog", async () => {
    for (const rows of [[], [row("outside", { directory: "/another/project" })]]) {
      const app = harness(rows)
      app.options.terminal.columns = () => 40
      const result = runListingUI(app.options)
      await app.ready()
      if (rows.length) {
        expect(app.last).toContain("No sessions in this view.")
        expect(app.last).toContain("a: show 1 across all projects")
      } else expect(app.last).toContain("No conversations in this database.")
      expect(app.last).toContain("q quit")
      app.keys.send("q")
      await result
    }
  })

  test("native sessions without tracker data stay visible with unknown terminal intent", async () => {
    for (const width of [40, 60, 100]) {
      const app = harness([row("legacy", { title: "Existing conversation", terminal: null, schemaVersion: null })])
      app.options.terminal.columns = () => width
      const result = runListingUI(app.options)
      await app.ready()
      const selected = app.last.split("\n").find((line) => line.startsWith("> "))!
      expect(selected).toContain(width >= 100 ? "Existing conversation" : "Ex")
      expect(app.last).not.toContain("Terminal state unknown")
      expect(app.last).toContain("—")
      expect(app.last).not.toContain("null")
      expect(app.last).not.toContain("closed")
      expect(app.last).not.toContain("stopped")
      expect(selected.slice(2, 6)).toBe("    ")
      expect(selected).toMatch(/^> \s+open/)
      expect(selected).not.toContain("■")
      expect(selected).not.toContain("○")
      app.keys.send("enter")
      expect(await result).toEqual({ sessionID: "legacy", directory: "/projects/one" })
    }
  })

  test("navigation resumes selected session after restoring terminal", async () => {
    const app = harness([row("one"), row("two", { directory: "/projects/one/subdir" }), row("three")])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("G", "k", "enter")
    expect(await result).toEqual({ sessionID: "three", directory: "/projects/one" })
    expect(app.entered).toBe(1)
    expect(app.exited).toBe(1)
    expect(app.unsubscribed).toBe(1)
    expect(app.keys.returned).toBe(true)
  })

  test("f forks a Claude conversation and names the copy after its title", async () => {
    const app = harness([row("claude-root", { client: "claude", title: "Plan" })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("f")
    expect(await result).toEqual({ sessionID: "claude-root", client: "claude", directory: "/projects/one", fork: { name: "Plan (fork)" } })
  })

  test("f explains that only Claude conversations can be forked and keeps the selector usable", async () => {
    const app = harness([row("root")])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("f")
    await app.frame((frame) => frame.includes("Sólo las conversaciones de Claude"))
    expect(app.exited).toBe(0)
    app.keys.send("enter")
    expect(await result).toEqual({ sessionID: "root", directory: "/projects/one" })
  })

  test("o resumes in current directory and a opens the all-project view from an empty list", async () => {
    const app = harness([row("other", { directory: "/projects/other" })])
    const result = runListingUI(app.options)
    await app.ready()
    expect(app.last).toContain("0 sessions")
    app.keys.send("a")
    await app.frame((frame) => frame.includes("1 session") && frame.includes("All sessions"))
    app.keys.send("o")
    expect(await result).toEqual({ sessionID: "other", directory: "/projects/one", moveDirectory: true })
    expect(app.exited).toBe(1)
  })

  test("a leaves an explicit project scope and then toggles back to cwd", async () => {
    const app = harness([row("one"), row("two", { directory: "/projects/two" })], { project: "/projects/two" })
    const result = runListingUI(app.options)
    await app.ready()
    expect(app.last).toContain("Sessions for /projects/two")
    expect(app.last).toContain("1 session")
    app.keys.send("a")
    await app.frame((frame) => frame.includes("2 sessions") && frame.includes("All sessions"))
    app.keys.send("a")
    await app.frame((frame) => frame.includes("1 session") && frame.includes("Sessions for /projects/one"))
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("one")
  })

  test("search is accent-insensitive, supports Unicode backspace and Enter keeps results for navigation", async () => {
    const app = harness([row("coffee", { title: "Café" }), row("other", { title: "Other" })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("/", "cafe", "🙂", "backspace", "enter")
    await app.frame((frame) => frame.includes("Filter: cafe") && frame.includes("1 of 2 sessions"))
    app.keys.send("enter")
    expect(await result).toEqual({ sessionID: "coffee", directory: "/projects/one" })
  })

  test("Enter finishes search without opening and allows navigation among the matches", async () => {
    const app = harness([row("one", { title: "Matching one" }), row("two", { title: "Matching two" }), row("z", { title: "Unrelated" })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("/", "matching", "enter")
    await app.frame((frame) => frame.includes("Filter: matching") && frame.includes("2 of 3 sessions"))
    expect(app.last.indexOf("Filter: matching")).toBeLessThan(app.last.indexOf("Matching one"))
    expect(app.exited).toBe(0)
    app.keys.send("j", "enter")
    expect((await result)?.sessionID).toBe("two")
  })

  test("Esc, refresh and scope changes clear the search and select the first row", async () => {
    for (const key of ["escape", "r", "a"]) {
      const app = harness([row("one", { title: "First" }), row("two", { title: "Second" })])
      const result = runListingUI(app.options)
      await app.ready()
      app.keys.send("/", "Second", "enter")
      await app.frame((frame) => frame.includes("Filter: Second"))
      app.keys.send(key)
      await app.frame((frame) => frame.includes("2 sessions") && !frame.includes("Filter: Second") && !frame.includes("loading…"))
      app.keys.send("enter")
      expect((await result)?.sessionID).toBe("one")
    }
  })

  test("Tab changes the state in place without moving rows, selection or separators until r", async () => {
    const records = [
      row("one", { updatedAt: 30 }), row("two", { updatedAt: 20 }),
      row("archived", { lifecycle: "archived", updatedAt: 15 }), row("stored", { lifecycle: "stashed", updatedAt: 10 }),
    ]
    const changes: string[] = []
    let loads = 0
    const app = harness(records, {
      load: async () => { loads++; return records.map((entry) => ({ ...entry })) },
      cycleLifecycle: async (id) => {
        changes.push(id)
        const target = records.find((entry) => entry.sessionID === id)!
        target.lifecycle = target.lifecycle === "open" ? "archived" : target.lifecycle === "archived" ? "stashed" : "open"
      },
    })
    const result = runListingUI(app.options)
    await app.ready()
    const positions = (frame = app.last) => {
      const lines = frame.split("\n")
      return {
        rows: records.map((entry) => lines.findIndex((line) => line.includes(entry.title))),
        selected: lines.findIndex((line) => line.startsWith("> ")),
        separators: lines.flatMap((line, index) => /^─+$/.test(line.trim()) ? [{ index, line }] : []),
      }
    }
    const original = positions()
    const firstLine = original.rows[0]!
    expect(firstLine).toBeGreaterThan(0)
    expect(original.rows).toEqual([firstLine, firstLine + 1, firstLine + 3, firstLine + 5])
    expect(original.selected).toBe(firstLine)
    expect(original.separators.map((entry) => entry.index)).toEqual([firstLine + 2, firstLine + 4])
    for (const state of ["archived", "stash", "open"]) {
      const before = loads
      const framesBefore = app.frames.length
      app.keys.send("tab")
      await app.frame((frame) => loads > before && new RegExp(`^> .*\\b${state}\\b.*Title one`, "m").test(frame)
        && !frame.includes("loading…") && !frame.includes("saving…"))
      expect(positions()).toEqual(original)
      for (const frame of app.frames.slice(framesBefore)) expect(positions(frame)).toEqual(original)
      records[1]!.activity = records[1]!.activity === "working" ? "stopped" : "working"
      const eventBefore = loads
      app.update()
      await app.frame((frame) => loads > eventBefore && frame.includes(records[1]!.activity === "working" ? "▶" : "■") && !frame.includes("loading…"))
      expect(positions()).toEqual(original)
    }
    expect(changes).toEqual(["one", "one", "one"])
    expect(records[0]!.lifecycle).toBe("open")
    app.keys.send("tab")
    await app.frame((frame) => /^> .*\barchived\b.*Title one/m.test(frame) && !frame.includes("loading…") && !frame.includes("saving…"))
    expect(positions()).toEqual(original)
    app.keys.send("r")
    await app.frame((frame) => /^> .*Title two/m.test(frame) && !frame.includes("loading…"))
    expect(positions().rows).toEqual([firstLine + 2, firstLine, firstLine + 3, firstLine + 5])
    expect(positions().separators.map((entry) => entry.index)).toEqual([firstLine + 1, firstLine + 4])
    app.keys.send("q")
    await result
  })

  test("p groups every open-terminal conversation by exact directory across clients", async () => {
    const records = [
      row("one", { priority: 1 }),
      row("codex", { client: "codex", directory: "/projects/one/", lifecycle: "archived", priority: 1 }),
      row("other", { directory: "/other/project", live: true, priority: 5 }),
      row("closed-terminal", { directory: "/closed", terminal: "closed", priority: 20 }),
      row("unknown-terminal", { directory: "/unknown", terminal: null, priority: 20 }),
      row("stash", { directory: "/outage", lifecycle: "stashed", live: false, priority: 3 }),
    ]
    const changes: unknown[] = []
    const app = harness(records, { adjustPriority: async (directory, direction, visible) => {
      changes.push([directory, direction, visible.map((entry) => entry.sessionID)])
      records.find((entry) => entry.directory === directory)!.priority = 0
    } })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("p")
    await app.frame((frame) => frame.includes("Priority Mode") && frame.includes("3 directories"))
    expect(app.last).toMatch(/^> .*Title other/m)
    expect(app.last).toContain("2 conversations")
    expect(app.last).toContain("Codex+OpenCode")
    expect(app.last).toContain("Title stash")
    expect(app.last).not.toContain("closed-terminal")
    expect(app.last).not.toContain("unknown-terminal")
    app.keys.send("alt-down")
    await app.frame((frame) => app.loads === 2 && !frame.includes("saving…") && !frame.includes("loading…"))
    expect(changes).toEqual([["/other/project", "down", ["other", "stash", "codex", "one"]]])
    expect(app.last).toMatch(/^> .*Title other/m)
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("other")
  })

  test("priority groups ignore conversation mutations and drill down before opening a member", async () => {
    const records = [
      row("one", { priority: 5, updatedAt: 20 }),
      row("two", { client: "codex", priority: 5, lifecycle: "archived", updatedAt: 10 }),
      row("child", { directory: "/projects/one/child", priority: 3 }),
      row("closed", { terminal: "closed" }),
    ]
    const changes: string[] = []
    const app = harness(records, { cycleLifecycle: async (id) => { changes.push(id) } })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("p")
    await app.frame((frame) => frame.includes("2 directories"))
    expect(app.last).not.toContain("toggle status")
    expect(app.last).not.toContain("open here")
    app.keys.send("tab", "o", "enter")
    await app.frame((frame) => !frame.includes("Priority Mode") && frame.includes("2 sessions"))
    expect(app.exited).toBe(0)
    expect(changes).toEqual([])
    expect(app.last).toContain("Title one")
    expect(app.last).toContain("Title two")
    expect(app.last).not.toContain("Title child")
    expect(app.last).not.toContain("Title closed")
    app.keys.send("escape")
    await app.frame((frame) => frame.includes("Priority Mode") && /^> .*2 conversations/m.test(frame))
    app.keys.send("enter", "down", "enter")
    expect(await result).toEqual({ sessionID: "two", client: "codex", directory: "/projects/one" })
  })

  test("directory selection survives reordered refreshes and explicit r", async () => {
    const app = harness([row("one", { directory: "/first", priority: 9 }), row("two", { directory: "/second", priority: 7 })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("p", "down")
    await app.frame((frame) => /^> .*Title two/m.test(frame))
    app.replace([row("replacement", { directory: "/second", priority: 10 }), row("one", { directory: "/first", priority: 9 })])
    await app.frame((frame) => /^> .*Title replacement/m.test(frame) && !frame.includes("loading…"))
    app.keys.send("r")
    await app.frame((frame) => app.loads === 3 && /^> .*Title replacement/m.test(frame) && !frame.includes("loading…"))
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("replacement")
  })

  test("priority groups scroll to the selected directory within the terminal height", async () => {
    const records = Array.from({ length: 20 }, (_, index) => row(String(index), { directory: `/projects/${String(index).padStart(2, "0")}`, priority: 20 - index }))
    const app = harness(records)
    app.options.terminal.rows = () => 9
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("p", "end")
    await app.frame((frame) => /^> .*Title 19/m.test(frame))
    expect(app.last.split("\n").length).toBeLessThanOrEqual(9)
    expect(app.last).toContain("20 directories")
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("19")
  })

  test("mutation failures remain visible and retry works without leaving the selector", async () => {
    let calls = 0
    const app = harness([row("one")], { cycleLifecycle: async () => { if (++calls === 1) throw new Error("database busy\x1b[2J") } })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("tab")
    await app.frame((frame) => frame.includes("Action failed: database busy") && !frame.includes("loading…"))
    expect(app.exited).toBe(0)
    app.keys.send("tab")
    await app.frame((frame) => app.loads === 3 && !frame.includes("Action failed") && !frame.includes("loading…"))
    expect(calls).toBe(2)
    app.keys.send("q")
    expect(await result).toBeNull()
  })

  test("directory search sees all member titles and clients and mutations use every eligible group", async () => {
    const records = [
      row("first", { priority: 3, directory: "/other/project" }),
      row("match", { priority: 2, title: "Hidden matching title" }),
      row("last", { priority: 2, client: "codex", lifecycle: "archived" }),
      row("outage", { live: false, priority: 9, directory: "/outage" }),
      row("closed", { terminal: "closed", directory: "/closed" }),
    ]
    const changes: unknown[] = []
    const app = harness(records, { adjustPriority: async (directory, direction, eligible) => {
      changes.push([directory, direction, eligible.map((entry) => entry.sessionID)])
    } })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("p", "/", "matching codex", "enter")
    await app.frame((frame) => frame.includes("Filter: matching codex") && frame.includes("1 of 3 directories"))
    expect(app.last).toContain("2 conversations")
    app.keys.send("alt-up")
    await app.frame((frame) => app.loads === 2 && !frame.includes("saving…") && !frame.includes("loading…"))
    expect(changes).toEqual([["/projects/one", "up", ["outage", "first", "last", "match"]]])
    expect(app.last).toContain("Filter: matching codex")
    app.keys.send("enter")
    await app.frame((frame) => frame.includes("2 sessions") && !frame.includes("Priority Mode"))
    expect(app.last).toContain("Title last")
    expect(app.last).toContain("Hidden matching title")
    app.keys.send("q")
    await result
  })

  test("a failed post-write notification refreshes committed state while preserving the error", async () => {
    let saved = false
    const app = harness([], {
      load: async () => [row("one", { lifecycle: saved ? "archived" : "open", updatedAt: saved ? 20 : 10 })],
      cycleLifecycle: async () => { saved = true; throw new Error("notification failed") },
    })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("tab")
    await app.frame((frame) => frame.includes("archived") && frame.includes("Action failed: notification failed") && !frame.includes("loading…"))
    expect(app.exited).toBe(0)
    expect(app.last).toMatch(/^> .*Title one/m)
    app.keys.send("q")
    await result
  })

  test("a pending mutation blocks repeated writes and opening but remains cancellable", async () => {
    let finish!: () => void
    let calls = 0
    const app = harness([row("one")], { cycleLifecycle: () => { calls++; return new Promise<void>((resolve) => { finish = resolve }) } })
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("tab")
    await app.frame((frame) => frame.includes("saving…"))
    app.keys.send("tab", "enter", "q")
    expect(await result).toBeNull()
    expect(calls).toBe(1)
    const frames = app.frames.length
    finish()
    for (let step = 0; step < 5; step++) await Promise.resolve()
    expect(app.frames).toHaveLength(frames)
  })

  test("Tab during a background refresh is applied and followed by a fresh post-write read", async () => {
    let state: ListingRow["lifecycle"] = "open"
    let calls = 0
    let loads = 0
    let releaseOldSnapshot!: (rows: ListingRow[]) => void
    const app = harness([], {
      load: async () => {
        loads++
        if (loads === 2) return await new Promise<ListingRow[]>((resolve) => { releaseOldSnapshot = resolve })
        return [row("one", { lifecycle: state, updatedAt: 20 }), row("two", { updatedAt: 10 })]
      },
      cycleLifecycle: async () => { calls++; state = "archived" },
    })
    const result = runListingUI(app.options)
    await app.ready()
    const rowPositions = () => ["one", "two"].map((id) => app.last.split("\n").findIndex((line) => line.includes(`Title ${id}`)))
    const originalPositions = rowPositions()
    expect(originalPositions[0]).toBeGreaterThan(0)
    expect(originalPositions[1]).toBe(originalPositions[0]! + 1)
    app.update()
    for (let step = 0; step < 5; step++) await Promise.resolve()
    expect(loads).toBe(2)
    app.keys.send("tab")
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(calls).toBe(1)
    expect<ListingRow["lifecycle"]>(state).toBe("archived")
    // The older read was already running. Its completion must schedule the post-write read.
    releaseOldSnapshot([row("one", { lifecycle: "open", updatedAt: 20 }), row("two", { updatedAt: 10 })])
    await app.frame((frame) => frame.includes("archived") && !frame.includes("saving…") && !frame.includes("loading…"))
    expect(loads).toBe(3)
    expect(app.last).toMatch(/^> .*Title one/m)
    expect(rowPositions()).toEqual(originalPositions)
    expect(app.last.split("\n")[originalPositions[0]!]).toMatch(/^> .*archived.*Title one/)
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("one")
  })

  test("preserves selection by session ID across a reordered event refresh", async () => {
    const app = harness([row("one", { updatedAt: 20 }), row("two", { updatedAt: 10 })])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("down")
    await app.frame((frame) => /^> .*Title two/m.test(frame))
    app.replace([row("new", { updatedAt: 30 }), row("two", { updatedAt: 10 }), row("one", { updatedAt: 20 })])
    await app.frame((frame) => frame.includes("3 sessions") && !frame.includes("loading…"))
    app.keys.send("enter")
    expect(await result).toEqual({ sessionID: "two", directory: "/projects/one" })
    expect(app.loads).toBe(2)
  })

  test("fits long lists in terminal height and resize does not reload", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => row(String(index).padStart(2, "0"), { title: `Session ${index}` }))
    const app = harness(rows)
    app.options.terminal.rows = () => 9
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("end", "resize")
    await app.frame((frame) => /^> .*Session 19/m.test(frame))
    expect(app.last.split("\n").length).toBeLessThanOrEqual(9)
    expect(app.last).toContain("Session 19")
    expect(app.last).not.toContain("Session 0 ")
    expect(app.loads).toBe(1)
    app.keys.send("home", "enter")
    expect((await result)?.sessionID).toBe("00")
  })

  test("resizing recalculates single-line rows without changing selection or reloading", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => row(String(index).padStart(2, "0"), {
      title: `${index} Session`, activity: "stopped", lifecycle: "stashed", terminal: "closed", slot: 3, slots: [3],
    }))
    const app = harness(rows)
    let columns = 40
    app.options.terminal.columns = () => columns
    app.options.terminal.rows = () => 16
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("end")
    await app.frame((frame) => /^> .*19 /m.test(frame))
    expect(app.last).toMatch(/^> .*■ {3,}stash\s+—\s+19 /m)
    expect(app.last).toContain("Enter open")
    const narrowRows = app.last.split("\n").filter((line) => /^[> ] .*■ {3,}stash/.test(line))
    expect(narrowRows.length).toBeGreaterThan(0)
    expect(app.last.split("\n").length).toBeLessThanOrEqual(16)
    for (const line of app.last.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40)
    columns = 100
    app.keys.send("resize")
    await app.frame((frame) => frame.includes("19 Session"))
    expect(app.last).toContain("19 Session")
    expect(app.last).toMatch(/^> .*19 Session/m)
    expect(app.last.split("\n").filter((line) => /^[> ] .*■ {3,}stash/.test(line)).length).toBeGreaterThanOrEqual(narrowRows.length)
    for (const line of app.last.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(100)
    const wide = app.last
    columns = 60
    app.keys.send("resize")
    await app.frame((frame) => frame !== wide && /^> .*19 /m.test(frame))
    expect(app.last.split("\n").filter((line) => /^[> ] .*■ {3,}stash/.test(line)).length).toBeGreaterThan(0)
    for (const line of app.last.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(60)
    expect(app.loads).toBe(1)
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("19")
  })

  test("reports load errors and supports explicit retry without dropping selection", async () => {
    let count = 0
    const app = harness([], { load: async () => { if (++count === 1) throw new Error("busy\x1b[2J"); return [row("recovered")] } })
    const result = runListingUI(app.options)
    await app.frame((frame) => frame.includes("Refresh failed: busy"))
    app.keys.send("r")
    await app.frame((frame) => frame.includes("1 session") && !frame.includes("loading…"))
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("recovered")
    expect(app.exited).toBe(1)
  })

  test("coalesces refreshes during a query and remains cancellable while that query is pending", async () => {
    const pending: ((rows: ListingRow[]) => void)[] = []
    const app = harness([], { load: () => new Promise((resolve) => { pending.push(resolve) }) })
    const result = runListingUI(app.options)
    await app.frame((frame) => frame.includes("loading…"))
    // Wait until the loader's microtask has begun without depending on a clock.
    await Promise.resolve()
    app.update()
    app.update()
    app.update()
    pending[0]!([row("one")])
    await app.frame((frame) => frame.includes("1 session") && frame.includes("loading…"))
    await Promise.resolve()
    expect(pending).toHaveLength(2)
    app.keys.send("q")
    expect(await result).toBeNull()
    expect(app.exited).toBe(1)
    const count = app.frames.length
    pending[1]!([row("too-late")])
    await Promise.resolve()
    await Promise.resolve()
    expect(app.frames).toHaveLength(count)
  })

  test("clamps the selection when a selected session disappears on refresh", async () => {
    const app = harness([row("one"), row("two")])
    const result = runListingUI(app.options)
    await app.ready()
    app.keys.send("end")
    await app.frame((frame) => /^> .*Title two/m.test(frame))
    app.replace([row("one")])
    await app.frame((frame) => frame.includes("1 session") && !frame.includes("loading…"))
    app.keys.send("enter")
    expect((await result)?.sessionID).toBe("one")
  })

  test("native database updates without visible changes do not repaint", async () => {
    const app = harness([row("one")])
    const result = runListingUI(app.options)
    await app.ready()
    const count = app.frames.length
    app.replace([row("one", { updatedAt: 99 })])
    // Synchronize after the load promise without requiring a render that must not happen.
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(app.loads).toBe(2)
    expect(app.frames).toHaveLength(count)
    app.keys.send("q")
    await result
  })

  test("activity dates load only the visible page and coalesce scrolling while a read is pending", async () => {
    const records = Array.from({ length: 20 }, (_, index) => row(String(index).padStart(2, "0")))
    const pending: { ids: readonly string[]; resolve: (dates: Record<string, number | null>) => void }[] = []
    const app = harness(records, { loadActivity: (ids) => new Promise((resolve) => { pending.push({ ids, resolve }) }) })
    app.options.terminal.rows = () => 10
    const result = runListingUI(app.options)
    await app.ready()
    for (let step = 0; step < 5; step++) await Promise.resolve()
    const visibleIDs = () => [...app.last.matchAll(/^[> ] .*Title (\d{2})/gm)].map((match) => match[1]!)
    expect(pending).toHaveLength(1)
    expect(pending[0]!.ids).toEqual(visibleIDs())
    expect(pending[0]!.ids.length).toBeGreaterThan(0)
    expect(pending[0]!.ids.length).toBeLessThan(20)
    app.keys.send("down", "down", "end")
    await app.frame((frame) => /^> .*Title 19/m.test(frame))
    expect(pending).toHaveLength(1)
    pending[0]!.resolve(Object.fromEntries(pending[0]!.ids.map((id) => [id, null])))
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(pending).toHaveLength(2)
    expect(pending[1]!.ids).toEqual(visibleIDs())
    expect(pending[1]!.ids.at(-1)).toBe("19")
    app.keys.send("q")
    expect(await result).toBeNull()
    const frames = app.frames.length
    pending[1]!.resolve({ "19": Date.now() })
    for (let step = 0; step < 5; step++) await Promise.resolve()
    expect(app.frames).toHaveLength(frames)
  })

  test("activity cache survives identical refreshes and ignores a response for an older session version", async () => {
    const pending: { ids: readonly string[]; resolve: (dates: Record<string, number | null>) => void }[] = []
    const app = harness([row("one", { updatedAt: 1 })], { loadActivity: (ids) => new Promise((resolve) => { pending.push({ ids, resolve }) }) })
    const result = runListingUI(app.options)
    await app.ready()
    for (let step = 0; step < 5; step++) await Promise.resolve()
    app.replace([row("one", { updatedAt: 2 })])
    for (let step = 0; step < 10; step++) await Promise.resolve()
    pending[0]!.resolve({ one: new Date(2024, 0, 12).getTime() })
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(app.last).not.toContain("Jan 12, 2024")
    expect(pending).toHaveLength(2)
    pending[1]!.resolve({ one: new Date(2025, 0, 12).getTime() })
    await app.frame((frame) => frame.includes("Jan 12, 2025"))
    app.replace([row("one", { updatedAt: 2 })])
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(pending).toHaveLength(2)
    expect(app.last).toContain("Jan 12, 2025")
    app.keys.send("q")
    await result
  })

  test("activity failures leave an unknown date with a visible error and can be retried", async () => {
    let calls = 0
    const app = harness([row("one")], { loadActivity: async () => {
      if (++calls === 1) throw new Error("read unavailable")
      return { one: new Date(2025, 0, 12).getTime() }
    } })
    const result = runListingUI(app.options)
    await app.frame((frame) => frame.includes("Activity dates unavailable: read unavailable"))
    expect(calls).toBe(1)
    expect(app.exited).toBe(0)
    app.keys.send("r")
    await app.frame((frame) => frame.includes("Jan 12, 2025") && !frame.includes("unavailable"))
    expect(calls).toBe(2)
    app.keys.send("q")
    await result
  })

  test("new snapshot observations invalidate activity dates even when session updatedAt stays unchanged", async () => {
    const pending: ((dates: Record<string, number | null>) => void)[] = []
    const app = harness([row("one", { activityObservedAt: 100 })], {
      loadActivity: () => new Promise((resolve) => { pending.push(resolve) }),
    })
    const result = runListingUI(app.options)
    await app.ready()
    for (let step = 0; step < 5; step++) await Promise.resolve()
    pending[0]!({ one: new Date(2024, 0, 12).getTime() })
    await app.frame((frame) => frame.includes("Jan 12, 2024"))
    app.replace([row("one", { activityObservedAt: 200 })])
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(pending).toHaveLength(2)
    expect(app.last).not.toContain("Jan 12, 2024")
    app.replace([row("one", { activityObservedAt: 300 })])
    for (let step = 0; step < 10; step++) await Promise.resolve()
    pending[1]!({ one: new Date(2024, 1, 12).getTime() })
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(pending).toHaveLength(3)
    expect(app.last).not.toContain("Feb 12, 2024")
    pending[2]!({ one: new Date(2025, 0, 12).getTime() })
    await app.frame((frame) => frame.includes("Jan 12, 2025"))
    app.keys.send("q")
    await result
  })

  test("r invalidates successful activity caches and rejects answers from before that refresh", async () => {
    const pending: ((dates: Record<string, number | null>) => void)[] = []
    const app = harness([row("one")], { loadActivity: () => new Promise((resolve) => { pending.push(resolve) }) })
    const result = runListingUI(app.options)
    await app.ready()
    for (let step = 0; step < 5; step++) await Promise.resolve()
    pending[0]!({ one: new Date(2024, 0, 12).getTime() })
    await app.frame((frame) => frame.includes("Jan 12, 2024"))
    app.keys.send("r")
    for (let step = 0; step < 15; step++) await Promise.resolve()
    expect(pending).toHaveLength(2)
    expect(app.last).not.toContain("Jan 12, 2024")
    app.keys.send("r")
    for (let step = 0; step < 10; step++) await Promise.resolve()
    pending[1]!({ one: new Date(2024, 1, 12).getTime() })
    for (let step = 0; step < 10; step++) await Promise.resolve()
    expect(pending).toHaveLength(3)
    expect(app.last).not.toContain("Feb 12, 2024")
    pending[2]!({ one: new Date(2025, 0, 12).getTime() })
    await app.frame((frame) => frame.includes("Jan 12, 2025"))
    app.keys.send("q")
    await result
  })

  test("Ctrl-C quits even during search and EOF restores terminal", async () => {
    for (const end of [false, true]) {
      const app = harness([row("one")])
      const result = runListingUI(app.options)
      await app.ready()
      if (end) app.keys.end()
      else app.keys.send("/", "ctrl-c")
      expect(await result).toBeNull()
      expect(app.exited).toBe(1)
      expect(app.unsubscribed).toBe(1)
    }
  })

  test("restores terminal after enter or render throws", async () => {
    for (const target of ["enter", "render"] as const) {
      const app = harness([row("one")])
      app.options.terminal[target] = () => { throw new Error(`${target} failed`) }
      await expect(runListingUI(app.options)).rejects.toThrow(`${target} failed`)
      expect(app.exited).toBe(1)
      if (target === "render") expect(app.unsubscribed).toBe(1)
    }
  })
})

test("Claude titles retain their local identity accent across rename, selection, archive and priority views", () => {
  const session = row("00000000-0000-0000-0000-000000000001", { client: "claude", title: "Claude original" })
  const color = "\x1b[38;2;148;226;213m"
  expect(formatListing([session], { color: true })).toContain(color + "Claude original")
  expect(formatListing([{ ...session, title: "Claude renamed" }], {
    color: true, interactive: true, selectedID: `claude:${session.sessionID}`,
  })).toContain(color + "Claude renamed")
  expect(formatListing([{ ...session, lifecycle: "archived" }], { color: true }))
    .toContain("\x1b[2;38;2;148;226;213mClaude original")
  expect(formatPriorityDirectories(priorityDirectoryRows([session]), { color: true })).toContain(color + "Claude original")
  expect(formatListing([session], { color: false })).not.toContain("\x1b")
})

test("client labels use distinct brand colors in session and priority views", () => {
  const examples = [
    { session: row("claude", { client: "claude" }), label: "Claude", code: "38;2;217;119;87" },
    { session: row("codex", { client: "codex" }), label: "Codex", code: "38;2;96;141;204" },
    { session: row("opencode"), label: "OpenCode", code: "38;2;156;163;175" },
    { session: row("local", { client: "codex", localProvider: "ollama" }), label: "Local", code: "38;2;249;226;175" },
  ]
  for (const { session, label, code } of examples) {
    for (const selected of [false, true]) {
      const options = { color: true, width: 160, interactive: selected, selectedID: selected ? (session.client ? `${session.client}:` : "") + session.sessionID : undefined }
      const output = formatListing([session], options)
      expect(output).toContain(`\x1b[${code}m${label}`)
      expect(formatPriorityDirectories(priorityDirectoryRows([session]), { ...options, selectedID: selected ? session.directory : undefined }))
        .toContain(`\x1b[${code}m${label}`)
      expect(stripVTControlCharacters(output)).toBe(formatListing([session], { ...options, color: false }))
    }
  }
})

test("mixed-client priority labels retain individual colors and clipping never changes column width", () => {
  const sessions = [row("one", { client: "claude" }), row("two", { client: "codex" })]
  const directories = priorityDirectoryRows(sessions)
  const output = formatPriorityDirectories(directories, { color: true, width: 160 })
  expect(output).toContain("\x1b[38;2;217;119;87mClaude\x1b[0m")
  expect(output).toContain("\x1b[38;2;96;141;204mCodex\x1b[0m")
  for (let width = 1; width <= 160; width++) {
    const options = { width, interactive: true, selectedID: sessions[0]!.directory }
    const plain = formatPriorityDirectories(directories, { ...options, color: false })
    const colored = formatPriorityDirectories(directories, { ...options, color: true })
    const content = (value: string) => value.split("\n").map(line => line.trimEnd()).join("\n")
    expect(content(stripVTControlCharacters(colored))).toBe(content(plain))
    for (const line of colored.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width)
  }
})
