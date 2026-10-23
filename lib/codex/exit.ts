import { readFile, unlink } from "node:fs/promises"
import type { RootCatalogRow } from "../catalog"
import { notifyCatalogChange } from "../catalog-events"
import { withFileLock } from "../file-lock"
import type { StoredTrackerState } from "../model"
import { getCodexRootSession } from "./catalog"
import { codexHome, defaultCodexDatabasePath } from "./paths"
import { readRuntime, runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding } from "./runtime"
import { updateCodexState } from "./store"
import { codexThreadColor } from "./thread-color"

export interface CodexExitPorts {
  bootID(): Promise<string>
  processExists(pid: number): Promise<boolean>
  root(database: string, sessionID: string): RootCatalogRow | undefined
  close(database: string, home: string, sessionID: string): Promise<StoredTrackerState>
}

const defaultPorts: CodexExitPorts = {
  bootID: async () => (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
  processExists: async (pid) => {
    try { await readFile(`/proc/${pid}/stat`); return true }
    catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
      throw error
    }
  },
  root: getCodexRootSession,
  close: (databasePath, home, sessionID) => updateCodexState({
    databasePath, codexHome: home, sessionID, update: () => ({ terminal: "closed" }),
  }),
}

/** Called only by the wrapper after a clean exit with no forwarded external signal. */
export async function finishCodexTerminal(options: {
  pid: number
  startTicks: string
  bootID: string
  env?: NodeJS.ProcessEnv
  ports?: CodexExitPorts
}): Promise<void> {
  const env = options.env ?? process.env
  if (env.SESSION_TRACKER_INTERNAL_RPC === "1" || !Number.isSafeInteger(options.pid) || options.pid <= 1
    || !/^\d+$/.test(options.startTicks) || !/^[a-zA-Z0-9-]{1,128}$/.test(options.bootID)) return
  const ports = options.ports ?? defaultPorts
  if (await ports.bootID() !== options.bootID || await ports.processExists(options.pid)) return
  const binding: CodexBinding = {
    process: { pid: options.pid, startTicks: options.startTicks, bootID: options.bootID }, kitty: null,
  }
  const directory = runtimeDirectory(env), paths = runtimePaths(directory, binding)
  await withFileLock(paths.lock, async () => {
    const current = await readRuntime(paths.state)
    if (!current?.opened || !/^[a-zA-Z0-9_-]{1,128}$/.test(current.sessionID)
      || current.binding.process.pid !== options.pid || current.binding.process.startTicks !== options.startTicks
      || current.binding.process.bootID !== options.bootID || current.closedExplicitly || current.exitIntent === "keep") return
    // Recheck after acquiring the lock: a recycled PID or reboot is never closure evidence.
    if (await ports.bootID() !== options.bootID || await ports.processExists(options.pid)) return
    const database = defaultCodexDatabasePath(env)
    const root = ports.root(database, current.sessionID)
    if (!root || root.sessionID !== current.sessionID || root.degraded) return
    if (root.terminal !== "closed") await ports.close(database, codexHome(env), current.sessionID)
    await writeRuntime(paths.state, { ...current, activity: "stopped", ended: true, closedExplicitly: true,
      exitTitle: root.title, exitColor: codexThreadColor(current.sessionID), autoArchived: false })
    await unlink(paths.snapshot).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
    await notifyCatalogChange(directory)
  }, 1)
}
