import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { watchSnapshots } from "../bin/polybar"
import { createRefreshScheduler, parseProcessStat, parseSnapshot, queryDesktop, type DesktopPorts, type DesktopSnapshot, type SnapshotFile } from "./desktop"

const now = 100_000
function snapshot(overrides: Partial<DesktopSnapshot["observation"]> = {}, pid = 100): DesktopSnapshot {
  return {
    schemaVersion: 1, instanceID: `instance-${pid}`,
    process: { pid, startTicks: "55", bootID: "boot" },
    kitty: { pid: pid + 1, startTicks: "55", bootID: "boot" },
    observation: { sessionID: `session-${pid}`, directory: "/project", title: "Conversation", lifecycle: "open", terminal: "open", activity: "working", observedAt: now, ...overrides },
  }
}
function tree(workspace = 102, window = 900) {
  return { type: "root", nodes: [{ type: "workspace", num: workspace, nodes: [], floating_nodes: [{ type: "con", pid: 0, window }] }] }
}
function fixtures(snapshots = [snapshot()]) {
  const files: SnapshotFile[] = snapshots.map((content) => ({ content, modifiedAt: now }))
  let currentTree: unknown = tree()
  let live: { startTicks: string; state: string } | undefined = { startTicks: "55", state: "S" }
  let windows: readonly number[] = [900]
  const ports: DesktopPorts = {
    now: () => now, readSnapshots: async () => files, readBootID: async () => "boot",
    readProcess: async () => live, readTree: async () => currentTree, findKittyWindows: async () => windows,
  }
  return { files, ports, setTree: (value: unknown) => { currentTree = value }, setLive: (value: typeof live) => { live = value }, setWindows: (value: readonly number[]) => { windows = value } }
}

describe("desktop projection", () => {
  test("keeps activity in slots 11 and 100 distinct from the first ten slots", async () => {
    const fixture = fixtures()
    fixture.setTree(tree(11))
    expect(await queryDesktop(fixture.ports)).toEqual({ 11: { activity: "working", degraded: false } })
    fixture.setTree(tree(200))
    expect(await queryDesktop(fixture.ports)).toEqual({ 100: { activity: "working", degraded: false } })
  })
  test("follows actual X11 location after movement, including floating windows and equivalent slots", async () => {
    const fixture = fixtures()
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "working", degraded: false } })
    fixture.setTree(tree(205))
    expect(await queryDesktop(fixture.ports)).toEqual({ 5: { activity: "working", degraded: false } })
    fixture.setTree(tree(105))
    expect(await queryDesktop(fixture.ports)).toEqual({ 5: { activity: "working", degraded: false } })
  })

  test("keeps unchanged observations without heartbeats while the exact process remains alive", async () => {
    const saved = snapshot({ observedAt: 1 })
    const fixture = fixtures([saved])
    fixture.files[0]!.modifiedAt = 1
    fixture.ports.now = () => now + 86_400_000
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "working", degraded: false } })
    fixture.setLive(undefined)
    expect(await queryDesktop(fixture.ports)).toEqual({})
    expect(saved.observation.terminal).toBe("open")
  })

  test("subscribes only to valid process identities and removes exited or hidden observations", async () => {
    const saved = snapshot()
    const fixture = fixtures([saved, snapshot({ lifecycle: "stashed" }, 200)])
    const watched: unknown[] = []
    fixture.ports.watchProcesses = (identities) => watched.push(identities)
    fixture.ports.findKittyWindows = async () => {
      expect(watched).toEqual([[saved.process, saved.kitty]])
      return [900]
    }
    await queryDesktop(fixture.ports)
    fixture.setLive(undefined)
    await queryDesktop(fixture.ports)
    fixture.files.splice(0)
    await queryDesktop(fixture.ports)
    expect(watched).toEqual([[saved.process, saved.kitty], [], []])
  })

  test("rejects process death, zombie state, PID reuse and a different boot", async () => {
    const saved = snapshot()
    const fixture = fixtures([saved])
    fixture.setLive(undefined)
    expect(await queryDesktop(fixture.ports)).toEqual({})
    fixture.setLive({ startTicks: "55", state: "Z" })
    expect(await queryDesktop(fixture.ports)).toEqual({})
    fixture.setLive({ startTicks: "56", state: "S" })
    expect(await queryDesktop(fixture.ports)).toEqual({})
    fixture.setLive({ startTicks: "55", state: "S" })
    saved.process.bootID = "earlier-boot"
    expect(await queryDesktop(fixture.ports)).toEqual({})
    saved.process.bootID = "boot"
    saved.kitty!.startTicks = "999"
    expect(await queryDesktop(fixture.ports)).toEqual({})
    expect(saved.observation.terminal).toBe("open")
  })

  test("hides closed, archived, stashed and unattached roots", async () => {
    const fixture = fixtures([
      snapshot({ terminal: "closed" }), snapshot({ lifecycle: "archived" }), snapshot({ lifecycle: "stashed" }),
      { ...snapshot(), kitty: null },
    ])
    expect(await queryDesktop(fixture.ports)).toEqual({})
  })

  test("aggregates asking over working over stopped while preserving unknown evidence", async () => {
    const fixture = fixtures([
      snapshot({ activity: "stopped" }, 100), snapshot({ activity: "working" }, 200),
      snapshot({ activity: "asking" }, 300), snapshot({ activity: null, error: "status unavailable" }, 400),
    ])
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "asking", degraded: true } })
    fixture.files.splice(2, 1)
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "working", degraded: true } })
    fixture.files.splice(0, 2)
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: null, degraded: true } })
  })

  test("combines both clients in a slot with the same activity precedence", async () => {
    const opencode = snapshot({ activity: "working", sessionID: "same" }, 100)
    const codex = snapshot({ client: "codex", activity: "asking", sessionID: "same" }, 200)
    const fixture = fixtures([opencode, codex])
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "asking", degraded: false } })
    codex.observation.activity = "stopped"
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "working", degraded: false } })
    opencode.observation.activity = "stopped"
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "stopped", degraded: false } })
  })

  test("client parsing remains compatible with old observations and rejects unknown sources", () => {
    expect(parseSnapshot(snapshot())?.observation.client).toBeUndefined()
    const codex = snapshot({ client: "codex" })
    codex.codexHome = "/home/user/.codex"
    codex.codexDatabasePath = "/home/user/.codex/state_5.sqlite"
    expect(parseSnapshot(codex)).toEqual(codex)
    expect(parseSnapshot({ ...codex, observation: { ...codex.observation, client: "unknown" } })).toBeUndefined()
    expect(parseSnapshot({ ...codex, codexDatabasePath: "relative/state.sqlite" })).toBeUndefined()
  })

  test("does not assign ambiguous Kitty windows to a guessed slot or use stale launch location", async () => {
    const fixture = fixtures()
    fixture.setTree({ nodes: [tree(1, 900), tree(2, 901)] })
    fixture.setWindows([900, 901])
    expect(await queryDesktop(fixture.ports)).toEqual({})
    fixture.setTree({ nodes: [tree(1, 900), tree(101, 901)] })
    expect(await queryDesktop(fixture.ports)).toEqual({ 1: { activity: "working", degraded: false } })
    fixture.setWindows([999])
    expect(await queryDesktop(fixture.ports)).toEqual({})
    fixture.setTree(tree(-1))
    fixture.setWindows([900])
    expect(await queryDesktop(fixture.ports)).toEqual({})
  })

  test("ignores malformed and incompatible snapshots without hiding valid roots", async () => {
    const fixture = fixtures()
    fixture.files.push(
      { content: null, modifiedAt: now },
      { content: { ...snapshot(), schemaVersion: 2 }, modifiedAt: now },
      { content: { ...snapshot(), observation: { ...snapshot().observation, activity: ["asking"] } }, modifiedAt: now },
    )
    expect(await queryDesktop(fixture.ports)).toEqual({ 2: { activity: "working", degraded: false } })
  })
})

test("parses process start time when /proc comm contains spaces and closing parentheses", () => {
  const fields = ["S", ...Array(18).fill("0"), "123456", "0"]
  expect(parseProcessStat(`42 (kitty worker) extra)) ${fields.join(" ")}`)).toEqual({ startTicks: "123456", state: "S" })
  expect(parseProcessStat("garbage")).toBeUndefined()
})

test("refreshes immediately, coalesces busy queries and stops scheduling after disposal", async () => {
  let calls = 0
  let running = 0
  let peak = 0
  let release!: () => void
  const errors: unknown[] = []
  const scheduler = createRefreshScheduler(async () => {
    calls++
    peak = Math.max(peak, ++running)
    if (calls === 1) await new Promise<void>((resolve) => { release = resolve })
    running--
  }, (error) => errors.push(error))
  try {
    scheduler.request()
    expect(calls).toBe(1)
    scheduler.request(); scheduler.request(); scheduler.request()
    expect(calls).toBe(1)
    release()
    await Bun.sleep(10)
    expect(calls).toBe(2)
    expect(peak).toBe(1)
    expect(errors).toEqual([])
    scheduler.dispose()
    scheduler.request()
    await Bun.sleep(10)
    expect(calls).toBe(2)
  } finally { scheduler.dispose() }
})

test("snapshot watcher follows missing ancestors, atomic publication and directory replacement without polling", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "session-tracker-v2-desktop-"))
  const directory = join(temporary, "parent", "runtime")
  let filenames: string[] = []
  let events = 0
  const watcher = watchSnapshots(directory, () => {
    events++
    void readdir(directory).then((files) => { filenames = files }, () => { filenames = [] })
  })
  async function until(predicate: () => boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return
      await Bun.sleep(5)
    }
    throw new Error("Snapshot event was not delivered")
  }
  try {
    await watcher.reconnect()
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, ".publish.tmp"), "{}")
    await rename(join(directory, ".publish.tmp"), join(directory, "instance.json"))
    await until(() => filenames.includes("instance.json"))
    await rename(directory, `${directory}-old`)
    await mkdir(directory)
    await writeFile(join(directory, "replacement.json"), "{}")
    await until(() => filenames.includes("replacement.json") && !filenames.includes("instance.json"))
    await Bun.sleep(20)
    const previous = events
    await writeFile(join(temporary, "unrelated"), "{}")
    await Bun.sleep(20)
    expect(events).toBe(previous)
    watcher.close()
    await writeFile(join(directory, "after-close.json"), "{}")
    await Bun.sleep(20)
    expect(events).toBe(previous)
  } finally {
    watcher.close()
    await rm(temporary, { recursive: true, force: true })
  }
})
