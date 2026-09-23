#!/usr/bin/env bun
import { execFile, spawn } from "node:child_process"
import { watch, type FSWatcher } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import { promisify } from "node:util"
import { createRefreshScheduler, parseProcessStat, queryDesktop, type DesktopPorts, type SlotProjection } from "../lib/desktop"
import { createProcessWatcher } from "../lib/process-watch"
import { applyStoredStates } from "../lib/metadata-view"
import { defaultDatabasePath } from "../lib/paths"

const exec = promisify(execFile)

/** Watch the directory and its creation boundary, including before the first publisher exists. */
export function watchSnapshots(directory: string, onChange: () => void) {
  const target = resolve(directory)
  const watchers = new Map<string, { watcher: FSWatcher; inode: string }>()
  let stopped = false
  let pending = false
  let connecting: Promise<void> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  function disconnect(path: string) {
    watchers.get(path)?.watcher.close()
    watchers.delete(path)
  }
  async function connect() {
    const desired = new Map<string, { inode: string; child?: string }>()
    let changed = false
    let candidate = target
    let child: string | undefined
    while (true) {
      try {
        const info = await stat(candidate)
        if (stopped) return
        if (info.isDirectory()) desired.set(candidate, { inode: `${info.dev}:${info.ino}`, child })
        if (candidate !== target) break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      const parent = dirname(candidate)
      if (parent === candidate) break
      child = basename(candidate)
      candidate = parent
    }
    if (stopped) return
    for (const [path, entry] of watchers) if (desired.get(path)?.inode !== entry.inode) { disconnect(path); changed = true }
    for (const [path, entry] of desired) {
      if (watchers.has(path)) continue
      const watcher = watch(path, (_event, filename) => {
        if (entry.child && filename !== null && String(filename) !== entry.child) return
        // Atomic publication can report only the temporary name. All target changes count.
        onChange()
        void reconnect()
      })
      watchers.set(path, { watcher, inode: entry.inode })
      changed = true
      watcher.on("error", () => { disconnect(path); onChange(); void reconnect() })
    }
    // Cover writes between an ancestor notification and attaching the new directory watch.
    if (changed) onChange()
  }
  async function reconnect(): Promise<void> {
    if (stopped) return
    if (connecting) { pending = true; return connecting }
    if (retry) { clearTimeout(retry); retry = undefined }
    connecting = (async () => {
      do {
        pending = false
        try { await connect() }
        catch {
          // Retry only a failed OS watch, never a periodic snapshot query.
          if (!stopped) retry = setTimeout(() => { retry = undefined; void reconnect().then(onChange) }, 1_000)
        }
      } while (pending && !stopped)
    })()
    try { await connecting } finally { connecting = undefined }
  }
  return {
    reconnect,
    close() {
      stopped = true
      if (retry) clearTimeout(retry)
      for (const path of watchers.keys()) disconnect(path)
    },
  }
}

export function createDesktopPorts(runtimeDirectory: string, databasePath?: string): DesktopPorts {
  return {
    now: () => Date.now(),
    async readSnapshots() {
      let names: string[]
      try { names = await readdir(runtimeDirectory) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
      }
      const files = await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => {
        const path = join(runtimeDirectory, name)
        try {
          const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)])
          return { content: JSON.parse(content) as unknown, modifiedAt: info.mtimeMs }
        } catch { return undefined }
      }))
      const available = files.filter((file) => file !== undefined)
      return databasePath ? applyStoredStates(databasePath, available) : available
    },
    async readBootID() { return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() },
    async readProcess(pid) {
      try { return parseProcessStat(await readFile(`/proc/${pid}/stat`, "utf8")) }
      catch { return undefined }
    },
    async readTree() {
      const result = await exec("i3-msg", ["-t", "get_tree"], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })
      return JSON.parse(result.stdout)
    },
    async findKittyWindows(pid) {
      try {
        const result = await exec("xdotool", ["search", "--pid", String(pid)], { timeout: 5_000 })
        return result.stdout.trim().split(/\s+/).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) return []
        throw error
      }
    },
  }
}

/** Focus repaints the last projection without waiting for the more expensive location scan. */
export function createDesktopUpdates(
  query: () => Promise<SlotProjection>,
  publish: (projection: SlotProjection) => void,
  request: () => void,
) {
  let cached: SlotProjection = {}
  let generation = 0
  let lastOutput: string | undefined
  const repaint = () => { lastOutput = JSON.stringify(cached); publish(cached) }
  return {
    async refresh() {
      const expected = generation
      const result = await query()
      if (expected !== generation) return
      cached = result
      if (JSON.stringify(cached) !== lastOutput) repaint()
    },
    clear() { generation++; cached = {}; repaint() },
    dispose() { generation++ },
    event(value: unknown) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return
      const event = value as Record<string, unknown>
      if (event.success === true) {
        // Initial connection and reconnects can follow missed workspace changes.
        repaint()
        request()
        return
      }
      if (typeof event.change !== "string") return
      if ("current" in event || "old" in event) {
        if (event.change === "focus") repaint()
        else if (["init", "empty", "move", "rename", "restored", "reload"].includes(event.change)) {
          repaint()
          request()
        }
      } else if ("container" in event && ["new", "move", "close"].includes(event.change)) request()
    },
  }
}

interface SubscriptionProcess {
  stdout: Readable
  kill(): unknown
  once(event: "error", callback: (error: Error) => void): unknown
  once(event: "close", callback: (code: number | null) => void): unknown
}

export async function subscribe(
  onEvent: (event: unknown) => void,
  signal: AbortSignal,
  launch: (args: readonly string[]) => SubscriptionProcess = (args) =>
    spawn("i3-msg", args, { stdio: ["ignore", "pipe", "ignore"] }),
) {
  while (!signal.aborted) {
    const child = launch(["-t", "subscribe", "-m", '["workspace","window"]'])
    const stop = () => { child.kill() }
    signal.addEventListener("abort", stop, { once: true })
    const lines = createInterface({ input: child.stdout })
    lines.on("line", (line) => {
      try {
        onEvent(JSON.parse(line))
      } catch { /* Ignore malformed IPC lines. */ }
    })
    const succeeded = await new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false))
      child.once("close", (code) => resolve(code === 0))
    })
    signal.removeEventListener("abort", stop)
    lines.close()
    if (signal.aborted) return
    // -m keeps all events on one connection; reconnect after an actual disconnect.
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve() }
      const timer = setTimeout(done, succeeded ? 100 : 1_000)
      signal.addEventListener("abort", done, { once: true })
    })
  }
}

export async function main(args = process.argv.slice(2)) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: bun bin/polybar.ts [--once] [--runtime-dir DIRECTORY] [--db PATH]\nRead-only JSON slot projection. Default: update on snapshot, metadata, i3 and process-exit events.\n")
    return
  }
  let once = false
  let databasePath = defaultDatabasePath()
  let runtimeDirectory = process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "opencode-session-tracker-v2") : undefined
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--once") once = true
    else if (args[index] === "--runtime-dir" && args[index + 1]) runtimeDirectory = args[++index]!
    else if (args[index] === "--db" && args[index + 1]) databasePath = args[++index]!
    else throw new Error("Usage: bun bin/polybar.ts [--once] [--runtime-dir DIRECTORY] [--db PATH]")
  }
  if (!runtimeDirectory) throw new Error("XDG_RUNTIME_DIR or --runtime-dir is required")
  const ports = createDesktopPorts(runtimeDirectory, databasePath)
  const query = () => queryDesktop(ports)
  const publish = (projection: SlotProjection) => { process.stdout.write(`${JSON.stringify(projection)}\n`) }
  if (once) { publish(await query()); return }
  const updates = createDesktopUpdates(async () => {
    const projection = await query()
    // A live projection requires the process-exit subscription as well as the initial identity check.
    return Object.keys(projection).length && !processes.available() ? {} : projection
  }, publish, () => scheduler.request())
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1_000
  const scheduler = createRefreshScheduler(async () => {
    await updates.refresh()
    if (retry) { clearTimeout(retry); retry = undefined }
    retryDelay = 1_000
  }, (error) => {
    // Clear the previous projection on an unavailable desktop; never retain stale busy indicators.
    updates.clear()
    process.stderr.write(`session-tracker-v2: ${error instanceof Error ? error.message : String(error)}\n`)
    if (!retry) {
      retry = setTimeout(() => { retry = undefined; scheduler.request() }, retryDelay)
      retryDelay = Math.min(retryDelay * 2, 30_000)
    }
  })
  const snapshots = watchSnapshots(runtimeDirectory, () => scheduler.request())
  const processes = createProcessWatcher(() => scheduler.request(), (error) => {
    updates.clear()
    process.stderr.write(`session-tracker-v2 process watcher: ${error instanceof Error ? error.message : String(error)}\n`)
  })
  ports.watchProcesses = (identities) => processes.watch(identities)
  const abort = new AbortController()
  const stop = () => {
    abort.abort(); scheduler.dispose(); updates.dispose(); snapshots.close(); processes.close()
    if (retry) clearTimeout(retry)
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  await snapshots.reconnect()
  scheduler.request()
  try { await subscribe(updates.event, abort.signal) }
  finally {
    stop()
    process.removeListener("SIGINT", stop)
    process.removeListener("SIGTERM", stop)
  }
}

if (import.meta.main) main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
