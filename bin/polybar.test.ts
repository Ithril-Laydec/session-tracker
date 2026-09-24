import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { createRefreshScheduler, type SlotProjection } from "../lib/desktop"
import { createDesktopUpdates, subscribe, watchSnapshots } from "./polybar"

const working: SlotProjection = { 2: { activity: "working", degraded: false } }
const stopped: SlotProjection = { 2: { activity: "stopped", degraded: false } }
const focus = { change: "focus", current: { num: 2 }, old: { num: 1 } }

test("temporary-only watcher events refresh after commit without periodic idle polling", async () => {
  const listeners = new Map<string, (filename: string | null) => void>()
  const timers = new Map<number, () => void>()
  let nextTimer = 0, refreshed = 0, temporaryExists = true
  const watcher = watchSnapshots("/runtime", () => { refreshed++ }, {
    async stat(path) {
      if (path.endsWith(".tmp") && !temporaryExists) throw Object.assign(new Error("renamed"), { code: "ENOENT" })
      return { dev: 1, ino: path.length, isDirectory: () => !path.endsWith(".tmp") }
    },
    watch(path, listener) {
      listeners.set(path, listener)
      return { close() { listeners.delete(path) }, on() {} }
    },
    later(callback) {
      const id = ++nextTimer; timers.set(id, callback)
      return () => { timers.delete(id) }
    },
  })
  const tick = async () => {
    for (const [id, callback] of [...timers]) { timers.delete(id); callback() }
    await Promise.resolve(); await Promise.resolve()
  }
  try {
    await watcher.reconnect()
    const initial = refreshed
    expect(timers.size).toBe(0)
    listeners.get("/runtime")!(".codex.tmp")
    expect(refreshed).toBe(initial + 1)
    await tick()
    expect(timers.size).toBe(1)
    temporaryExists = false // Final rename itself deliberately emits no event.
    await tick()
    expect(refreshed).toBe(initial + 2)
    expect(timers.size).toBe(0)
    await tick()
    expect(refreshed).toBe(initial + 2)
  } finally { watcher.close() }
})

test("workspace focus repaints immediately during a pending scan without requesting another scan", async () => {
  const published: SlotProjection[] = []
  const requests: undefined[] = []
  let query = Promise.resolve(working)
  let calls = 0
  const updates = createDesktopUpdates(async () => { calls++; return query },
    (projection) => published.push(projection), () => requests.push(undefined))
  await updates.refresh()
  let complete!: (value: SlotProjection) => void
  query = new Promise((resolve) => { complete = resolve })
  const pending = updates.refresh()

  updates.event(focus)
  expect(published).toEqual([working, working])
  expect(requests).toEqual([])
  expect(calls).toBe(2)
  complete(stopped)
  await pending
  expect(published).toEqual([working, working, stopped])
})

test("unchanged event-driven activity remains available for focus repaints until invalidated", async () => {
  const published: SlotProjection[] = []
  const updates = createDesktopUpdates(async () => working, (projection) => published.push(projection), () => {})
  updates.event(focus)
  expect(published.pop()).toEqual({})
  await updates.refresh()
  updates.event(focus)
  expect(published.pop()).toEqual(working)
  updates.clear()
  updates.event(focus)
  expect(published.pop()).toEqual({})
  updates.event(focus)
  expect(published.pop()).toEqual({})
})

test("duplicate snapshot events do not repaint unchanged activity but focus still does", async () => {
  const published: SlotProjection[] = []
  let value = working
  const updates = createDesktopUpdates(async () => structuredClone(value), (projection) => published.push(projection), () => {})
  await updates.refresh()
  await updates.refresh()
  expect(published).toEqual([working])
  updates.event(focus)
  expect(published).toEqual([working, working])
  value = stopped
  await updates.refresh()
  expect(published).toEqual([working, working, stopped])
})

test("stopping the reader suppresses a late scan result and error retries", async () => {
  const published: SlotProjection[] = []
  let release!: (projection: SlotProjection) => void
  const updates = createDesktopUpdates(() => new Promise((resolve) => { release = resolve }),
    (projection) => published.push(projection), () => {})
  const pending = updates.refresh()
  updates.dispose()
  release(working)
  await pending
  expect(published).toEqual([])

  let reject!: (error: Error) => void
  const errors: unknown[] = []
  const scheduler = createRefreshScheduler(() => new Promise((_, fail) => { reject = fail }), (error) => errors.push(error))
  scheduler.request()
  scheduler.dispose()
  reject(new Error("shutdown during desktop query"))
  await Promise.resolve()
  expect(errors).toEqual([])
})

test("failed refresh clears the cached projection as well as the displayed activity", async () => {
  const published: SlotProjection[] = []
  let fail = false
  const updates = createDesktopUpdates(async () => {
    if (fail) throw new Error("desktop unavailable")
    return working
  }, (projection) => published.push(projection), () => {})
  await updates.refresh()
  fail = true
  let onError!: () => void
  const failed = new Promise<void>((resolve) => { onError = resolve })
  const scheduler = createRefreshScheduler(updates.refresh, () => { updates.clear(); onError() })
  try {
    scheduler.request()
    await failed
    updates.event(focus)
    expect(published).toEqual([working, {}, {}])
  } finally { scheduler.dispose() }
})

test("liveness watcher failure invalidates a scan already in flight", async () => {
  const published: SlotProjection[] = []
  let release!: (projection: SlotProjection) => void
  const updates = createDesktopUpdates(() => new Promise((resolve) => { release = resolve }),
    (projection) => published.push(projection), () => {})
  const scanning = updates.refresh()
  updates.clear()
  release(working)
  await scanning
  updates.event(focus)
  expect(published).toEqual([{}, {}])
})

test("layout changes request immediate scans while focus, titles and urgency avoid extra scans", () => {
  const published: SlotProjection[] = []
  const requests: undefined[] = []
  const updates = createDesktopUpdates(async () => working, (projection) => published.push(projection),
    () => requests.push(undefined))
  for (const change of ["new", "move", "close"]) updates.event({ change, container: {} })
  for (const change of ["init", "empty", "move", "rename", "restored", "reload"]) updates.event({ change, current: {} })
  expect(requests).toEqual(Array(9).fill(undefined))
  expect(published).toHaveLength(6)
  for (const change of ["focus", "title", "urgent", "floating", "fullscreen_mode", "mark"]) {
    updates.event({ change, container: {} })
  }
  updates.event({ change: "urgent", current: {} })
  for (const malformed of [null, [], "focus", {}, { change: "focus" }, { success: false }]) updates.event(malformed)
  expect(requests).toHaveLength(9)
  expect(published).toHaveLength(6)
  updates.event(focus)
  expect(requests).toHaveLength(9)
  expect(published).toHaveLength(7)
})

test("continuous subscription delivers bursts and reconnect acknowledgements repaint and refresh", async () => {
  class Subscription extends EventEmitter {
    stdout = new PassThrough()
    killed = false
    kill() { this.killed = true; this.stdout.end(); this.emit("close", 0); return true }
  }
  const children: Subscription[] = []
  const args: (readonly string[])[] = []
  const published: SlotProjection[] = []
  const requests: undefined[] = []
  const updates = createDesktopUpdates(async () => working, (projection) => published.push(projection),
    () => requests.push(undefined))
  await updates.refresh()
  let reconnected!: () => void
  const ready = new Promise<void>((resolve) => { reconnected = resolve })
  const abort = new AbortController()
  const running = subscribe(updates.event, abort.signal, (commandArgs) => {
    args.push(commandArgs)
    const child = new Subscription()
    children.push(child)
    if (children.length === 2) reconnected()
    return child
  })
  try {
    expect(args[0]).toEqual(["-t", "subscribe", "-m", '["workspace","window"]'])
    children[0]!.stdout.write(`${JSON.stringify({ success: true })}\nmalformed\n${JSON.stringify(focus)}\n${JSON.stringify(focus)}\n`)
    expect(published).toEqual([working, working, working, working])
    expect(requests).toEqual([undefined])
    expect(children).toHaveLength(1)
    children[0]!.kill()
    await ready
    children[1]!.stdout.write(`${JSON.stringify({ success: true })}\n`)
    expect(requests).toEqual([undefined, undefined])
    expect(published).toEqual([working, working, working, working, working])
  } finally {
    abort.abort()
    await running
  }
  expect(children[1]!.killed).toBe(true)
})
