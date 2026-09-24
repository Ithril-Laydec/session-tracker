import { describe, expect, test } from "bun:test"
import { createTestKeymap } from "@opentui/keymap/testing"
import { createTuiController, installTrackedExit, resolveRootSession, type TrackerPort } from "./tui-controller"
import type { Observation, TrackerState } from "./model"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function observation(sessionID: string): Observation {
  return { sessionID, directory: "/project", title: sessionID, lifecycle: "open", terminal: "open", activity: "stopped", observedAt: 1 }
}

function harness() {
  const calls: string[] = []
  const published: Observation[] = []
  const state = (sessionID: string): TrackerState => ({ schemaVersion: 1, sessionID, lifecycle: "open", terminal: "open" })
  const tracker: TrackerPort = {
    async open(id) { calls.push(`open:${id}`); return state(id) },
    async close(id, lifecycle) {
      calls.push(`close:${id}${lifecycle === undefined ? "" : `:${lifecycle}`}`)
      return { ...state(id), terminal: "closed", ...(lifecycle === undefined ? {} : { lifecycle }) }
    },
    async setLifecycle(id, lifecycle) { calls.push(`lifecycle:${id}:${lifecycle}`); return { ...state(id), lifecycle } },
    async observe(id) { calls.push(`observe:${id}`); return observation(id) },
  }
  const controller = createTuiController(tracker, {
    async publish(value) { published.push(value) },
    async clear() { calls.push("clear") },
    async remove() { calls.push("remove") },
  })
  return { tracker, controller, calls, published }
}

describe("TUI root selection and serial observation", () => {
  test("confirmed interaction reopens only the selected root", async () => {
    const { controller, calls } = harness()
    await controller.select({ id: "root" })
    const before = calls.length
    await controller.interact("child")
    expect(calls).toHaveLength(before)
    await controller.interact("root")
    expect(calls.slice(before)).toEqual(["lifecycle:root:open", "observe:root"])
  })

  test.each(["archived", "stashed"] as const)("a %s close wins over queued and late interaction", async (lifecycle) => {
    const { tracker, controller, calls } = harness()
    await controller.select({ id: "root" })
    const read = deferred<Observation>()
    const started = deferred<void>()
    tracker.observe = async () => { started.resolve(); return read.promise }
    const refresh = controller.refresh()
    await started.promise
    const interaction = controller.interact("root")
    const close = controller.close(lifecycle)
    read.resolve(observation("root"))
    await Promise.all([refresh, interaction, close])
    await controller.interact("root")
    expect(calls.filter((call) => call.startsWith("lifecycle:"))).toEqual([])
    expect(calls.at(-1)).toBe(`close:root:${lifecycle}`)
  })

  test("an interaction queued before navigation cannot reactivate the old root", async () => {
    const { tracker, controller, calls } = harness()
    await controller.select({ id: "a" })
    const read = deferred<Observation>()
    const started = deferred<void>()
    tracker.observe = async (id) => {
      if (id === "a") { started.resolve(); return read.promise }
      return observation(id)
    }
    const refresh = controller.refresh()
    await started.promise
    const interaction = controller.interact("a")
    const selection = controller.select({ id: "b" })
    read.resolve(observation("a"))
    await Promise.all([refresh, interaction, selection])
    expect(calls.filter((call) => call.startsWith("lifecycle:"))).toEqual([])
  })

  test("direct navigation to a nested child resolves its actual root without writing child state", async () => {
    const { controller, calls } = harness()
    const session = (id: string, parentID?: string) => ({ id, parentID, directory: "/p", title: id })
    await controller.select(session("other-root"))
    const root = await resolveRootSession(session("grandchild", "child"), async (id) =>
      id === "child" ? session("child", "actual-root") : session("actual-root"))
    await controller.select(root)
    expect(controller.current()).toBe("actual-root")
    expect(calls.filter((call) => call.startsWith("open:"))).toEqual(["open:other-root", "open:actual-root"])
    await expect(resolveRootSession(session("a", "b"), async () => session("b", "a"))).rejects.toThrow("identity mismatch")
    await expect(resolveRootSession(session("a", "b"), async (id) => session(id, id === "a" ? "b" : "a"))).rejects.toThrow("cycle")
  })

  test("child inspection keeps observing the selected root; changing roots never closes the old one", async () => {
    const { controller, calls, published } = harness()
    await controller.select({ id: "root-a" })
    await controller.select({ id: "child", parentID: "root-a" })
    await controller.select({ id: "root-b" })
    expect(calls).toEqual(["clear", "open:root-a", "observe:root-a", "observe:root-a", "clear", "open:root-b", "observe:root-b"])
    expect(published.map((item) => item.sessionID)).toEqual(["root-a", "root-a", "root-b"])
    expect(controller.current()).toBe("root-b")
  })

  test("a child-only startup never initializes child metadata", async () => {
    const { controller, calls } = harness()
    await controller.select({ id: "child", parentID: "root" })
    await controller.refresh()
    expect(calls).toEqual([])
  })

  test("old observation cannot publish after switching roots", async () => {
    const { tracker, controller, published } = harness()
    await controller.select({ id: "a" })
    published.length = 0
    const read = deferred<Observation>()
    const started = deferred<void>()
    tracker.observe = async (id) => {
      if (id === "a") { started.resolve(); return read.promise }
      return observation(id)
    }
    const refresh = controller.refresh()
    await started.promise
    const switchRoot = controller.select({ id: "b" })
    read.resolve(observation("a"))
    await Promise.all([refresh, switchRoot])
    expect(published.map((item) => item.sessionID)).toEqual(["b"])
  })

  test("repeated refresh requests share one observation and do not write open again", async () => {
    const { tracker, controller, calls } = harness()
    await controller.select({ id: "root" })
    const read = deferred<Observation>()
    let reads = 0
    tracker.observe = async () => { reads++; return read.promise }
    const first = controller.refresh()
    const second = controller.refresh()
    expect(first).toBe(second)
    read.resolve(observation("root"))
    await Promise.all([first, second])
    expect(reads).toBe(1)
    expect(calls.filter((call) => call.startsWith("open:"))).toEqual(["open:root"])
  })

  test("a failed root read explicitly clears the previous fact without closing durable state", async () => {
    const { tracker, controller, calls } = harness()
    await controller.select({ id: "root" })
    tracker.observe = async () => { throw new Error("session read unavailable") }
    await expect(controller.refresh()).rejects.toThrow("unavailable")
    expect(calls.at(-1)).toBe("clear")
    expect(calls.some((call) => call.startsWith("close:"))).toBe(false)
  })

  test("a native activity event invalidates an older in-flight read", async () => {
    const { tracker, controller, published } = harness()
    await controller.select({ id: "root" })
    published.length = 0
    const oldRead = deferred<Observation>()
    const started = deferred<void>()
    let reads = 0
    tracker.observe = async () => {
      if (reads++ === 0) { started.resolve(); return oldRead.promise }
      return { ...observation("root"), activity: "asking" }
    }
    const stale = controller.refresh()
    await started.promise
    const latest = controller.invalidateActivity()
    oldRead.resolve({ ...observation("root"), activity: "working" })
    await Promise.all([stale, latest])
    expect(published.map((item) => item.activity)).toEqual(["asking"])
  })

  test("generic disposal drains in-flight work without publishing it or closing the durable latch", async () => {
    const { tracker, controller, calls, published } = harness()
    await controller.select({ id: "root" })
    published.length = 0
    const read = deferred<Observation>()
    const started = deferred<void>()
    tracker.observe = async () => { started.resolve(); return read.promise }
    const refresh = controller.refresh()
    await started.promise
    const dispose = controller.dispose()
    read.resolve(observation("root"))
    await Promise.all([refresh, dispose])
    await controller.refresh()
    expect(published).toEqual([])
    expect(calls).toEqual(["clear", "open:root", "observe:root", "remove"])
  })

  test("home removes only derived display data; explicit quit closes the last selected root", async () => {
    const { controller, calls } = harness()
    await controller.select({ id: "a" })
    await controller.select(undefined)
    expect(calls.at(-1)).toBe("clear")
    expect(calls.some((call) => call.startsWith("close:"))).toBe(false)
    await controller.select({ id: "b" })
    await controller.select({ id: "child", parentID: "b" })
    await controller.close()
    await controller.refresh()
    expect(calls.at(-1)).toBe("close:b")
  })

  test("close is rejected during unresolved selection and lifecycle edits target the root", async () => {
    const { controller, calls } = harness()
    await controller.select({ id: "root" })
    controller.pauseSelection()
    await expect(controller.close()).rejects.toThrow("loading")
    await controller.select({ id: "child", parentID: "root" })
    await controller.setLifecycle("stashed")
    expect(calls).toContain("lifecycle:root:stashed")
    expect(calls.some((call) => call.startsWith("close:"))).toBe(false)
  })

  test("failed close allows a retry and refresh without reopening a closed latch", async () => {
    const { tracker, controller, calls } = harness()
    await controller.select({ id: "root" })
    tracker.close = async () => { throw new Error("database unavailable") }
    await expect(controller.close()).rejects.toThrow("database unavailable")
    await controller.refresh()
    tracker.close = async (id) => ({ schemaVersion: 1, sessionID: id, lifecycle: "open", terminal: "closed" })
    await controller.close()
    await controller.select({ id: "other" })
    expect(calls.filter((call) => call.startsWith("open:"))).toEqual(["open:root"])
  })

  test.each(["archived", "stashed"] as const)("combined %s close freezes root selection and pending observations before enqueue", async (lifecycle) => {
    const { tracker, controller, calls, published } = harness()
    await controller.select({ id: "root" })
    published.length = 0
    const read = deferred<Observation>()
    const started = deferred<void>()
    tracker.observe = async () => { started.resolve(); return read.promise }
    const refresh = controller.refresh()
    await started.promise
    const close = controller.close(lifecycle)
    await controller.select({ id: "other" })
    await controller.pauseSelection(true)
    await controller.invalidateActivity()
    await controller.refresh()
    await expect(controller.close(lifecycle)).rejects.toThrow("already in progress")
    read.resolve(observation("root"))
    await Promise.all([refresh, close])
    expect(published).toEqual([])
    expect(controller.current()).toBe("root")
    expect(calls).toEqual(["clear", "open:root", "observe:root", `close:root:${lifecycle}`])
  })

  test("a failed combined close restores selection and allows retry with the requested organization", async () => {
    const { tracker, controller, calls } = harness()
    await controller.select({ id: "root" })
    const close = tracker.close
    tracker.close = async () => { throw new Error("persistence failed") }
    await expect(controller.close("archived")).rejects.toThrow("persistence failed")
    await controller.refresh()
    await controller.select({ id: "other" })
    tracker.close = close
    await controller.close("stashed")
    expect(calls).toContain("open:other")
    expect(calls.at(-1)).toBe("close:other:stashed")
    expect(calls.some((call) => call.startsWith("lifecycle:"))).toBe(false)
  })

  test("combined close without a selected root rejects without freezing future selection", async () => {
    const { controller, calls } = harness()
    await expect(controller.close("archived")).rejects.toThrow("Select a root")
    await expect(controller.close("stashed")).rejects.toThrow("Select a root")
    expect(calls).toEqual([])
    await controller.select({ id: "root" })
    await controller.close("archived")
    expect(calls.at(-1)).toBe("close:root:archived")
    const empty = harness()
    await empty.controller.close()
    expect(empty.calls).toEqual([])
  })
})

describe("real keymap explicit-quit wiring", () => {
  test("wraps an already-registered global command and waits for durable close", async () => {
    const { keymap, cleanup } = createTestKeymap()
    const committed = deferred<void>()
    const exited = deferred<void>()
    const calls: string[] = []
    keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { calls.push("exit"); exited.resolve() } }] })
    const hook = installTrackedExit(keymap, async () => { calls.push("close"); await committed.promise }, () => {})
    keymap.dispatchCommand("app.exit")
    expect(calls).toEqual(["close"])
    committed.resolve()
    await exited.promise
    expect(calls).toEqual(["close", "exit"])
    hook.dispose()
    cleanup()
  })

  test("failed durable close keeps the app running and reports the failure", async () => {
    const { keymap, cleanup } = createTestKeymap()
    const reported = deferred<void>()
    let exits = 0
    keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { exits++ } }] })
    const hook = installTrackedExit(keymap, async () => { throw new Error("offline") }, () => { reported.resolve() })
    keymap.dispatchCommand("app.exit")
    await reported.promise
    expect(exits).toBe(0)
    hook.dispose()
    cleanup()
  })

  test("an existing permission app.exit retains precedence until it is dismissed", async () => {
    const { keymap, cleanup } = createTestKeymap()
    const exited = deferred<void>()
    const calls: string[] = []
    keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { calls.push("exit"); exited.resolve() } }] })
    const permission = keymap.registerLayer({ commands: [{ name: "app.exit", run() { calls.push("reject") } }] })
    const hook = installTrackedExit(keymap, async () => { calls.push("close") }, () => {})
    keymap.dispatchCommand("app.exit")
    expect(calls).toEqual(["reject"])
    permission()
    await Promise.resolve() // keymap's batched state event installs the global overlay
    keymap.dispatchCommand("app.exit")
    await exited.promise
    expect(calls).toEqual(["reject", "close", "exit"])
    hook.dispose()
    cleanup()
  })

  test("a permission command registered after the hook is never interpreted as a quit", () => {
    const { keymap, cleanup } = createTestKeymap()
    const calls: string[] = []
    keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { calls.push("exit") } }] })
    const hook = installTrackedExit(keymap, async () => { calls.push("close") }, () => {})
    keymap.registerLayer({ commands: [{ name: "app.exit", run() { calls.push("reject") } }] })
    keymap.dispatchCommand("app.exit")
    expect(calls).toEqual(["reject"])
    hook.dispose()
    cleanup()
  })

  test("future global layers are wrapped; plugin disposal restores their original behavior", async () => {
    const { keymap, cleanup } = createTestKeymap()
    const calls: string[] = []
    const hook = installTrackedExit(keymap, async () => { calls.push("close") }, () => {})
    keymap.registerLayer({ commands: [{ name: "app.exit", slashName: "exit", run() { calls.push("exit") } }] })
    hook.dispose()
    keymap.dispatchCommand("app.exit")
    expect(calls).toEqual(["exit"])
    cleanup()
  })
})
