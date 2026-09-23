import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import type { ProcessIdentity } from "./snapshot"

export interface ProcessWatcher {
  watch(identities: readonly ProcessIdentity[]): void
  available(): boolean
  close(): void
}

// A single helper sleeps in the kernel's selector until stdin changes or a pidfd
// becomes readable. It belongs to this reader, not to a separate service.
export function createProcessWatcher(
  onChange: () => void,
  onError: (error: unknown) => void = () => {},
  options: { launch?: () => ChildProcessWithoutNullStreams; retryMs?: number } = {},
): ProcessWatcher {
  const helper = fileURLToPath(new URL("../bin/watch-processes.py", import.meta.url))
  const launch = options.launch ?? (() => spawn("python3", [helper], { stdio: "pipe" }))
  let desired = "[]\n"
  let child: ChildProcessWithoutNullStreams | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let ready = false
  let failures = 0

  function start() {
    if (stopped || child) return
    let current: ChildProcessWithoutNullStreams
    try { current = launch() } catch (error) { failed(error); return }
    child = current
    const lines = createInterface({ input: current.stdout })
    let stderr = ""
    current.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-1024) })
    function fail(error: unknown) {
      if (child !== current) return
      child = undefined
      ready = false
      lines.close()
      current.stdin.destroy()
      current.stdout.destroy()
      current.stderr.destroy()
      current.kill()
      failed(error)
    }
    current.once("error", fail)
    current.once("close", (code, signal) => {
      fail(new Error(`Process watcher exited (${signal ?? code})${stderr ? `: ${stderr.trim()}` : ""}`))
    })
    current.stdin.on("error", fail)
    current.stdout.on("error", fail)
    current.stderr.on("error", fail)
    lines.on("line", (line) => {
      if (stopped || child !== current) return
      try {
        const event = JSON.parse(line)
        if (event.event === "ready") {
          ready = true
          failures = 0
          onChange()
        } else if (event.event === "exit") {
          onChange()
        } else {
          fail(new Error(event.message ?? "Invalid process watcher event"))
        }
      } catch (error) { fail(error) }
    })
    current.stdin.write(desired)
  }

  function failed(error: unknown) {
    if (stopped) return
    onError(error)
    if (stopped) return
    // Retry only a failed helper; a healthy idle helper schedules no timers.
    const delay = Math.min((options.retryMs ?? 1000) * 2 ** failures++, 30_000)
    retry = setTimeout(() => { retry = undefined; start() }, delay)
    retry.unref()
  }

  return {
    watch(identities) {
      if (stopped) return
      const entries = new Map(identities.map(({ pid, startTicks, bootID }) => [
        JSON.stringify([pid, startTicks, bootID]), { pid, startTicks, bootID },
      ]))
      const next = JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)) + "\n"
      if (next === desired) return
      desired = next
      if (child) child.stdin.write(desired)
      else if (!retry) start()
    },
    available: () => ready,
    close() {
      stopped = true
      ready = false
      if (retry) clearTimeout(retry)
      retry = undefined
      const current = child
      child = undefined
      current?.stdin.end()
      current?.kill()
    },
  }
}
