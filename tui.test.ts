import { expect, test } from "bun:test"
import { createTestKeymap } from "@opentui/keymap/testing"
import type { TuiPluginApi, TuiRouteCurrent } from "@opencode-ai/plugin/tui"
import { startSessionTracker, type TuiDependencies } from "./tui"
import { watchRoute } from "./lib/reactive-route"
import { createTracker } from "./lib/tracker"
import { createInteractionHooks } from "./server"
import { interactionCommand } from "./lib/interaction-command"
import type { TrackerPort } from "./lib/tui-controller"
import { METADATA_KEY, type Observation, type SessionSource, type SourceSession, type TrackerState } from "./lib/model"

// Exercise Solid's actual reactive runtime without JSX or process-wide module mocks.
const solid = require("solid-js/dist/solid.js") as typeof import("solid-js")

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function harness() {
  const { keymap, cleanup } = createTestKeymap()
  const calls: string[] = []
  const observations: Observation[] = []
  const retries = new Map<number, { milliseconds: number; run: () => void }>()
  let nextRetryID = 0
  const listeners = new Map<string, (event: { properties: any }) => void>()
  const state: TrackerState = { schemaVersion: 1, sessionID: "root", lifecycle: "open", terminal: "open" }
  const root: SourceSession = { id: "root", title: "root", directory: "/project", metadata: { [METADATA_KEY]: state } }
  const child: SourceSession = { id: "child", parentID: "root", title: "child", directory: "/project" }
  const [route, setRoute] = solid.createSignal<TuiRouteCurrent>({ name: "session", params: { sessionID: "child" } })
  let dispose: () => Promise<void> = async () => {}
  const api = {
    keymap,
    route: { get current() { return route() } },
    state: { session: { get: (id: string) => id === "child" ? child : root } },
    event: { on(type: string, listener: (event: { properties: any }) => void) {
      listeners.set(type, listener)
      return () => { listeners.delete(type) }
    } },
    ui: { toast() { calls.push("toast") } },
    lifecycle: { onDispose(callback: () => Promise<void>) { dispose = callback } },
  } as unknown as TuiPluginApi
  const source: SessionSource = {
    async get() { throw new Error("Cached sessions should avoid SDK reads") },
    async updateMetadata() {},
    async live() { return { statuses: {}, questions: [], permissions: [] } },
  }
  const tracker: TrackerPort = {
    async open(id: string) { calls.push(`open:${id}`); return state },
    async close(id: string) { calls.push(`close:${id}`); return state },
    async setLifecycle(_id: string, lifecycle: TrackerState["lifecycle"]) { return { ...state, lifecycle } },
    async observe(id: string): Promise<Observation> {
      calls.push(`observe:${id}`)
      return { sessionID: id, title: id, directory: "/project", lifecycle: "open", terminal: "open", activity: "stopped", observedAt: 1 }
    },
  }
  let published: (() => void) | undefined
  async function start(overrides: TuiDependencies = {}) {
    await startSessionTracker(api, {
      source, tracker,
      publisher: {
        async publish(observation) { observations.push(observation); published?.(); published = undefined },
        async clear() { calls.push("clear") },
        async remove() { calls.push("remove") },
      },
      watchRoute: (read, changed) => watchRoute(read, changed, solid),
      later(milliseconds, callback) {
        const id = ++nextRetryID
        retries.set(id, { milliseconds, run: () => { retries.delete(id); callback() } })
        return () => { retries.delete(id) }
      },
      ...overrides,
    })
  }
  return {
    api, calls, observations, retries, listeners, root, tracker, setRoute, start,
    nextPublication: () => new Promise<void>((resolve) => { published = resolve }),
    emit: (type: string, properties: unknown = {}) => listeners.get(type)?.({ properties }),
    async dispose() { await dispose(); cleanup() },
  }
}

function persistedTracker(root: SourceSession) {
  return createTracker({
    async get(id) {
      if (id !== root.id) throw new Error("Unexpected conversation")
      return structuredClone(root)
    },
    async updateMetadata(_id, metadata) { root.metadata = structuredClone(metadata) },
    async live() { return { statuses: {}, questions: [], permissions: [] } },
  })
}

test.each(["archived", "stashed"] as const)("a submitted root prompt reopens %s via the server bridge, preserving other state", async (lifecycle) => {
  const h = harness()
  h.root.metadata = { other: "keep", [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "root", lifecycle, terminal: "closed", priority: 2,
    recovery: { slot: 4 },
  } }
  await h.start({ tracker: persistedTracker(h.root) })
  expect(h.root.metadata[METADATA_KEY]).toMatchObject({ lifecycle, terminal: "open" })
  const hook = createInteractionHooks({ tui: { publish: async ({ body }) => {
    if (body) h.emit(body.type, body.properties)
  } } })
  const next = h.nextPublication()
  await hook["chat.message"]!({ sessionID: "root" }, {} as never)
  await next
  expect(h.root.metadata).toEqual({ other: "keep", [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "root", lifecycle: "open", terminal: "open", priority: 2,
    recovery: { slot: 4 },
  } })
  await h.dispose()
})

test.each(["permission.replied", "question.replied", "question.rejected"] as const)("%s reopens a root but ignores subagent replies", async (event) => {
  const h = harness()
  h.root.metadata![METADATA_KEY] = { schemaVersion: 1, sessionID: "root", lifecycle: "stashed", terminal: "open" }
  await h.start({ tracker: persistedTracker(h.root) })
  h.emit(event, { sessionID: "child", requestID: "child-request" })
  await Promise.resolve()
  expect(h.root.metadata![METADATA_KEY]).toMatchObject({ lifecycle: "stashed" })
  const next = h.nextPublication()
  h.emit(event, { sessionID: "root", requestID: "root-request" })
  await next
  expect(h.root.metadata![METADATA_KEY]).toMatchObject({ lifecycle: "open" })
  await h.dispose()
})

test("opening, status, assistant/history/replay messages and organization metadata never reactivate a conversation", async () => {
  const h = harness()
  h.root.metadata![METADATA_KEY] = { schemaVersion: 1, sessionID: "root", lifecycle: "archived", terminal: "open" }
  await h.start({ tracker: persistedTracker(h.root) })
  for (const event of ["session.status", "permission.asked", "question.asked"]) {
    const next = h.nextPublication()
    h.emit(event, { sessionID: "root" })
    await next
  }
  for (const role of ["assistant", "user"]) {
    h.emit("message.updated", { info: { id: "msg_replay", sessionID: "root", role, time: { created: Date.now() } } })
    h.emit("message.part.updated", { part: { messageID: "msg_replay", sessionID: "root", type: "text", text: "replayed" } })
  }
  h.emit("tui.command.execute", { command: "prompt.submit" })
  h.emit("tui.command.execute", { command: interactionCommand("child") })
  h.emit("tui.command.execute", { command: interactionCommand("unrelated") })
  const next = h.nextPublication()
  h.root.metadata![METADATA_KEY] = { ...(h.root.metadata![METADATA_KEY] as object), lifecycle: "stashed" }
  h.emit("session.updated", { info: h.root })
  await next
  expect(h.root.metadata![METADATA_KEY]).toMatchObject({ lifecycle: "stashed" })
  await h.dispose()
})

test("a first prompt arriving on home is applied when its new root becomes visible", async () => {
  const h = harness()
  h.setRoute({ name: "home" })
  const applied = deferred<void>()
  h.tracker.setLifecycle = async (id, lifecycle) => {
    h.calls.push(`lifecycle:${id}:${lifecycle}`)
    applied.resolve()
    return { schemaVersion: 1, sessionID: id, lifecycle, terminal: "open" }
  }
  await h.start()
  h.emit("tui.command.execute", { command: interactionCommand("root") })
  expect(h.calls.filter((call) => call.startsWith("lifecycle:"))).toEqual([])
  h.setRoute({ name: "session", params: { sessionID: "root" } })
  await applied.promise
  expect(h.calls.filter((call) => call.startsWith("lifecycle:"))).toEqual(["lifecycle:root:open"])
  await h.dispose()
})

test("a prompt received during initial selection is not lost", async () => {
  const h = harness()
  const opened = deferred<TrackerState>()
  const started = deferred<void>()
  h.tracker.open = async () => { started.resolve(); return opened.promise }
  h.tracker.setLifecycle = async (id, lifecycle) => {
    h.calls.push(`lifecycle:${id}:${lifecycle}`)
    return { schemaVersion: 1, sessionID: id, lifecycle, terminal: "open" }
  }
  const starting = h.start()
  await started.promise
  h.emit("tui.command.execute", { command: interactionCommand("root") })
  opened.resolve({ schemaVersion: 1, sessionID: "root", lifecycle: "stashed", terminal: "open" })
  await starting
  expect(h.calls.filter((call) => call.startsWith("lifecycle:"))).toEqual(["lifecycle:root:open"])
  await h.dispose()
})

test("a pending home prompt is discarded if navigation selects a different conversation", async () => {
  const h = harness()
  h.setRoute({ name: "home" })
  h.tracker.setLifecycle = async (id, lifecycle) => {
    h.calls.push(`lifecycle:${id}:${lifecycle}`)
    return { schemaVersion: 1, sessionID: id, lifecycle, terminal: "open" }
  }
  await h.start()
  h.emit("tui.command.execute", { command: interactionCommand("other-root") })
  const next = h.nextPublication()
  h.setRoute({ name: "session", params: { sessionID: "root" } })
  await next
  await h.dispose()
  expect(h.calls.filter((call) => call.startsWith("lifecycle:"))).toEqual([])
})

test("TUI uses root events and reactive navigation with no periodic reads, then disposes without closing", async () => {
  const h = harness()
  await h.start()
  const slashCommands = h.api.keymap.getCommandEntries({ visibility: "reachable", namespace: "palette" })
    .map((entry) => entry.command.slashName)
  expect(slashCommands.toSorted()).toEqual(["archive", "stash", "tracker-close", "tracker-open"])
  expect(h.retries.size).toBe(0)
  expect(h.calls).toEqual(["clear", "open:root", "observe:root"])
  h.emit("permission.asked", { sessionID: "child" })
  expect(h.observations.length).toBe(1)
  const next = h.nextPublication()
  h.emit("permission.asked", { sessionID: "root" })
  await next
  expect(h.observations.map((item) => item.sessionID)).toEqual(["root", "root"])
  h.setRoute({ name: "home" })
  // Solid calls navigation immediately; there is no 250 ms route timer.
  expect(h.calls.at(-1)).toBe("clear")
  await h.dispose()
  expect(h.calls.some((call) => call.startsWith("close:"))).toBe(false)
  expect(h.calls.at(-1)).toBe("remove")
  expect(h.retries.size).toBe(0)
  expect(h.listeners.size).toBe(0)
  h.setRoute({ name: "session", params: { sessionID: "root" } })
  expect(h.calls.at(-1)).toBe("remove")
})

test.each([
  ["archive", "archived"], ["stash", "stashed"], ["tracker-close", undefined], ["exit", undefined],
] as const)("/%s resolves a conversation created after startup even when its route notification was missed", async (slash, lifecycle) => {
  const h = harness()
  h.setRoute({ name: "home" })
  h.tracker.close = async (id, organization) => {
    h.calls.push(`close:${id}:${organization}`)
    return { schemaVersion: 1, sessionID: id, lifecycle: organization ?? "open", terminal: "closed" }
  }
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { h.calls.push("exit") } }] })
  await h.start({ watchRoute: () => () => {} })
  h.setRoute({ name: "session", params: { sessionID: "root" } })
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable" })
    .find((entry) => entry.command.slashName === slash)!.command
  await command.run({} as never)
  expect(h.calls).toContain(`close:root:${lifecycle}`)
  expect(h.calls.at(-1)).toBe("exit")
  expect(h.calls).not.toContain("toast")
  await h.dispose()
})

test("/archive verifies the visible route instead of archiving the previously tracked root", async () => {
  const h = harness()
  const closed: string[] = []
  h.tracker.close = async (id) => {
    closed.push(id)
    return { schemaVersion: 1, sessionID: id, lifecycle: "archived", terminal: "closed" }
  }
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { h.calls.push("exit") } }] })
  await h.start({ watchRoute: () => () => {} })
  h.api.state.session.get = (id) => ({ ...h.root, id }) as never
  h.setRoute({ name: "session", params: { sessionID: "other" } })
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable" })
    .find((entry) => entry.command.slashName === "archive")!.command
  await command.run({} as never)
  expect(closed).toEqual(["other"])
  expect(h.calls.at(-1)).toBe("exit")
  await h.dispose()
})

test("/archive on home never archives the previously tracked root when the route notification was missed", async () => {
  const h = harness()
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { h.calls.push("exit") } }] })
  await h.start({ watchRoute: () => () => {} })
  h.setRoute({ name: "home" })
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable" })
    .find((entry) => entry.command.slashName === "archive")!.command
  await command.run({} as never)
  expect(h.calls).toContain("toast")
  expect(h.calls).not.toContain("exit")
  expect(h.calls.filter((call) => call.startsWith("close:"))).toEqual([])
  await h.dispose()
})

test("/tracker-open resolves the visible root after a missed route notification", async () => {
  const h = harness()
  h.setRoute({ name: "home" })
  const changed: string[] = []
  h.tracker.setLifecycle = async (id, lifecycle) => {
    changed.push(`${id}:${lifecycle}`)
    return { schemaVersion: 1, sessionID: id, lifecycle, terminal: "open" }
  }
  await h.start({ watchRoute: () => () => {} })
  h.setRoute({ name: "session", params: { sessionID: "child" } })
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable" })
    .find((entry) => entry.command.slashName === "tracker-open")!.command
  await command.run({} as never)
  expect(changed).toEqual(["root:open"])
  expect(h.calls).not.toContain("toast")
  await h.dispose()
})

test("/archive stops when navigation changes during its root lookup", async () => {
  const h = harness()
  h.setRoute({ name: "home" })
  const read = deferred<SourceSession>(), started = deferred<void>()
  h.api.state.session.get = () => undefined
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { h.calls.push("exit") } }] })
  await h.start({
    watchRoute: () => () => {},
    source: { async get() { started.resolve(); return read.promise }, async updateMetadata() {}, async live() { return { statuses: {}, permissions: [], questions: [] } } },
  })
  h.setRoute({ name: "session", params: { sessionID: "root" } })
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable" })
    .find((entry) => entry.command.slashName === "archive")!.command
  const running = command.run({} as never)
  await started.promise
  h.setRoute({ name: "session", params: { sessionID: "other" } })
  read.resolve(h.root)
  await running
  expect(h.calls).toContain("toast")
  expect(h.calls).not.toContain("exit")
  expect(h.calls.filter((call) => call.startsWith("close:"))).toEqual([])
  await h.dispose()
})

test.each(["session.status", "permission.asked", "session.updated"])(
  "%s recovers the visible conversation after a missed route notification without polling or tracking the event's child",
  async (type) => {
    const h = harness()
    h.setRoute({ name: "home" })
    await h.start({ watchRoute: () => () => {} })
    h.setRoute({ name: "session", params: { sessionID: "root" } })
    h.emit(type, type === "session.updated" ? { info: { ...h.root, id: "child", parentID: "root" } } : { sessionID: "child" })
    for (let turn = 0; turn < 30; turn++) await Promise.resolve()
    expect(h.observations.map((value) => value.sessionID)).toEqual(["root"])
    expect(h.calls).toContain("open:root")
    expect(h.calls).not.toContain("open:child")
    expect(h.retries.size).toBe(0)
    await h.dispose()
  },
)

test("/archive reports a failed visible-root lookup once and does not close the previously selected conversation", async () => {
  const h = harness()
  const errors: string[] = []
  h.api.ui.toast = (input) => { errors.push(input.message) }
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { h.calls.push("exit") } }] })
  await h.start({
    watchRoute: () => () => {},
    source: { async get() { throw new Error("Session lookup unavailable") }, async updateMetadata() {}, async live() { return { statuses: {}, permissions: [], questions: [] } } },
  })
  h.api.state.session.get = () => undefined
  h.setRoute({ name: "session", params: { sessionID: "other" } })
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable" })
    .find((entry) => entry.command.slashName === "archive")!.command
  await command.run({} as never)
  expect(errors).toEqual(["Session lookup unavailable"])
  expect(h.calls).not.toContain("exit")
  expect(h.calls.filter((call) => call.startsWith("close:"))).toEqual([])
  await h.dispose()
})

test.each([
  ["archive", "archived"], ["stash", "stashed"],
] as const)("/%s persists organization and terminal together before the global process exit", async (slash, lifecycle) => {
  const h = harness()
  const writing = deferred<void>(), commit = deferred<void>(), exited = deferred<void>()
  const order: string[] = []
  const writes: Record<string, unknown>[] = []
  h.root.metadata![METADATA_KEY] = { ...(h.root.metadata![METADATA_KEY] as TrackerState), priority: 7 }
  h.root.metadata!.otherPlugin = { keep: true }
  const tracker = createTracker({
    async get() { return structuredClone(h.root) },
    async updateMetadata(id, metadata) {
      order.push(`write:${id}`)
      writes.push(structuredClone(metadata))
      writing.resolve()
      await commit.promise
      h.root.metadata = structuredClone(metadata)
      order.push("committed")
    },
    async live() { return { statuses: {}, questions: [], permissions: [] } },
  })
  h.tracker.close = tracker.close
  h.tracker.setLifecycle = tracker.setLifecycle
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { order.push("exit"); exited.resolve() } }] })
  // A request widget's app.exit rejects the ask; /archive and /stash must reach the process exit.
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", run() { order.push("reject") } }] })
  await h.start()
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable", namespace: "palette" })
    .find((entry) => entry.command.slashName === slash)!.command
  h.api.keymap.dispatchCommand(command.name)
  await writing.promise
  expect(order).toEqual(["write:root"])
  expect(writes).toEqual([{ [METADATA_KEY]: {
    schemaVersion: 1, sessionID: "root", lifecycle, terminal: "closed", priority: 7,
  }, otherPlugin: { keep: true } }])
  h.api.keymap.dispatchCommand(command.name)
  h.emit("session.status", { sessionID: "root" })
  h.emit("tui.command.execute", { command: interactionCommand("root") })
  h.emit("question.replied", { sessionID: "root" })
  commit.resolve()
  await exited.promise
  h.emit("tui.command.execute", { command: interactionCommand("root") })
  h.emit("permission.replied", { sessionID: "root" })
  expect(order).toEqual(["write:root", "committed", "exit"])
  expect(h.root.metadata).toEqual(writes[0]!)
  expect(h.calls.some((call) => call === "toast")).toBe(false)
  await h.dispose()
  expect(writes).toHaveLength(1)
})

test.each([
  ["archive", "archived"], ["stash", "stashed"],
] as const)("/%s keeps the process running after a failed save and permits retry", async (slash, lifecycle) => {
  const h = harness()
  const reported = deferred<void>(), exited = deferred<void>()
  let fail = true
  let exits = 0
  const before = structuredClone(h.root.metadata)
  const tracker = createTracker({
    async get() { return structuredClone(h.root) },
    async updateMetadata(_id, metadata) {
      if (fail) throw new Error("database unavailable")
      h.root.metadata = structuredClone(metadata)
    },
    async live() { return { statuses: {}, questions: [], permissions: [] } },
  })
  h.tracker.close = tracker.close
  h.api.ui.toast = () => { reported.resolve() }
  h.api.keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { exits++; exited.resolve() } }] })
  await h.start()
  const command = h.api.keymap.getCommandEntries({ visibility: "reachable", namespace: "palette" })
    .find((entry) => entry.command.slashName === slash)!.command
  h.api.keymap.dispatchCommand(command.name)
  await reported.promise
  expect(exits).toBe(0)
  expect(h.root.metadata).toEqual(before!)
  fail = false
  h.api.keymap.dispatchCommand(command.name)
  await exited.promise
  expect(exits).toBe(1)
  expect(h.root.metadata?.[METADATA_KEY]).toMatchObject({ lifecycle, terminal: "closed" })
  await h.dispose()
})

test("native reconnect refreshes once; unchanged session metadata and child updates cause no reads", async () => {
  const h = harness()
  await h.start()
  h.emit("session.updated", { info: h.root })
  h.emit("session.updated", { info: { ...h.root, id: "child", parentID: "root" } })
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(h.calls).toEqual(["clear", "open:root", "observe:root"])
  const reconnected = h.nextPublication()
  h.emit("server.connected")
  await reconnected
  expect(h.calls.filter((call) => call === "observe:root").length).toBe(2)
  expect(h.calls.filter((call) => call === "open:root").length).toBe(1)
  expect(h.retries.size).toBe(0)
  const updated = h.nextPublication()
  h.emit("session.updated", { info: { ...h.root, metadata: { [METADATA_KEY]: { schemaVersion: 1, sessionID: "root", lifecycle: "stashed", terminal: "open" } } } })
  await updated
  expect(h.calls.filter((call) => call === "observe:root").length).toBe(3)
  await h.dispose()
})

test("unavailable live state schedules a one-shot retry and success returns to event-only operation", async () => {
  const h = harness()
  const observe = h.tracker.observe
  h.tracker.observe = async (id) => ({ ...await observe(id), activity: null, error: "offline" })
  await h.start()
  expect(h.observations.at(-1)?.activity).toBeNull()
  expect([...h.retries.values()].map((retry) => retry.milliseconds)).toEqual([1_000])
  h.tracker.observe = observe
  const recovered = h.nextPublication()
  ;[...h.retries.values()][0]!.run()
  await recovered
  // Publisher completion precedes the controller's successful-observation callback.
  await Promise.resolve()
  expect(h.observations.at(-1)?.activity).toBe("stopped")
  expect(h.retries.size).toBe(0)
  await h.dispose()
})

test("activity arriving during initial observation forces a fresh view after that read", async () => {
  const h = harness()
  const read = deferred<Observation>()
  const started = deferred<void>()
  const observe = h.tracker.observe
  let reads = 0
  h.tracker.observe = async (id) => {
    if (reads++ === 0) { started.resolve(); return read.promise }
    return { ...await observe(id), activity: "asking" }
  }
  const starting = h.start()
  await started.promise
  h.emit("question.asked", { sessionID: "root" })
  read.resolve({ sessionID: "root", directory: "/project", title: "root", lifecycle: "open", terminal: "open", activity: "working", observedAt: 1 })
  await starting
  // The invalidation queues its follow-up observation behind startup.
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(h.observations.at(-1)?.activity).toBe("asking")
  expect(reads).toBe(2)
  await h.dispose()
})

test("failed initial session read retries without activity events and cancels retries on disposal", async () => {
  const h = harness()
  const observe = h.tracker.observe
  h.tracker.observe = async () => { throw new Error("server unavailable") }
  await h.start()
  expect(h.observations).toEqual([])
  expect(h.calls.at(-1)).toBe("toast")
  expect([...h.retries.values()].map((retry) => retry.milliseconds)).toEqual([1_000])
  ;[...h.retries.values()][0]!.run()
  // A failed retry queues one later attempt, rather than a repeating interval.
  for (let turn = 0; turn < 15; turn++) await Promise.resolve()
  expect([...h.retries.values()].map((retry) => retry.milliseconds)).toEqual([2_000])
  h.tracker.observe = observe
  const recovered = h.nextPublication()
  h.emit("server.connected")
  await recovered
  await Promise.resolve()
  expect(h.retries.size).toBe(0)
  h.tracker.observe = async (id) => ({ ...await observe(id), activity: null })
  const unavailable = h.nextPublication()
  h.emit("session.status", { sessionID: "root" })
  await unavailable
  await Promise.resolve()
  expect(h.retries.size).toBe(1)
  await h.dispose()
  expect(h.retries.size).toBe(0)
})

test("root deletion clears display without changing durable terminal state; disposal cancels retry", async () => {
  const h = harness()
  const observe = h.tracker.observe
  h.tracker.observe = async (id) => ({ ...await observe(id), activity: null })
  await h.start()
  expect(h.retries.size).toBe(1)
  h.emit("session.deleted", { info: h.root })
  expect(h.calls.at(-1)).toBe("clear")
  expect(h.retries.size).toBe(0)
  await h.dispose()
  expect(h.calls.some((call) => call.startsWith("close:"))).toBe(false)
})

test("failed route resolution clears the previous conversation immediately", async () => {
  const h = harness()
  await h.start()
  h.api.state.session.get = () => undefined
  h.setRoute({ name: "session", params: { sessionID: "uncached" } })
  expect(h.calls.at(-1)).toBe("clear")
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(h.calls.at(-1)).toBe("toast")
  expect(h.retries.size).toBe(1)
  await h.dispose()
})

test("invalid metadata events cannot escape the host event handler or retain stale display", async () => {
  const h = harness()
  await h.start()
  expect(() => h.emit("session.updated", { info: { ...h.root, metadata: { [METADATA_KEY]: { schemaVersion: 2 } } } })).not.toThrow()
  expect(h.calls.slice(-2)).toEqual(["toast", "clear"])
  expect(h.retries.size).toBe(1)
  await h.dispose()
})

test("failed reconnect lookup clears old activity even when the selected route has not changed", async () => {
  const h = harness()
  await h.start()
  const before = h.calls.length
  h.api.state.session.get = () => undefined
  h.emit("server.connected")
  for (let turn = 0; turn < 15; turn++) await Promise.resolve()
  expect(h.calls.slice(before)).toEqual(["clear", "toast"])
  expect(h.retries.size).toBe(1)
  expect(h.calls.some((call) => call.startsWith("close:"))).toBe(false)
  await h.dispose()
})
