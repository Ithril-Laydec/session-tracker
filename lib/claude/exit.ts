import { readFile, unlink } from "node:fs/promises"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { notifyCatalogChange } from "../catalog-events"
import { withFileLock } from "../file-lock"
import { bindingAlive, type ClientBinding } from "../process-binding"
import { clientRuntimePaths, readRuntimeJSON, runtimeDirectory, writeRuntimeJSON } from "../runtime"
import { defaultClaudeStorePath } from "./paths"
import { getEntry, mutateClaude, putEntry } from "./store"
import { claudeThreadColor } from "./thread-color"
import { hasOtherLiveClaudeSession, readClaudeTerminalRuntime, withClaudeTerminalLock } from "./terminal"

export interface ClaudeExitPorts {
  bootID(): Promise<string>
  processExists(pid: number): Promise<boolean>
  alive(binding: ClientBinding): Promise<boolean>
  /** Marks the conversation closed and returns its title for the exit summary. */
  close(store: string, sessionID: string): string | undefined
}

const defaultPorts: ClaudeExitPorts = {
  bootID: async () => (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
  processExists: async (pid) => {
    try { await readFile(`/proc/${pid}/stat`); return true }
    catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
      throw error
    }
  },
  alive: bindingAlive,
  close: (store, sessionID) => mutateClaude(store, (db) => {
    const entry = getEntry(db, sessionID)
    if (entry && entry.terminal !== "closed") putEntry(db, { ...entry, terminal: "closed" })
    return entry?.title
  }),
}

/** The owner wrapper invokes this only after a clean exit, never an external signal. */
export async function finishClaudeTerminal(options: {
  pid: number
  startTicks: string
  bootID: string
  env?: NodeJS.ProcessEnv
  ports?: Partial<ClaudeExitPorts>
}): Promise<void> {
  if (!Number.isSafeInteger(options.pid) || options.pid <= 1 || !/^\d+$/.test(options.startTicks)
    || !/^[a-zA-Z0-9-]{1,128}$/.test(options.bootID)) return
  const env = options.env ?? process.env, ports = { ...defaultPorts, ...options.ports }
  if (await ports.bootID() !== options.bootID || await ports.processExists(options.pid)) return
  const processIdentity = { pid: options.pid, startTicks: options.startTicks, bootID: options.bootID }
  const directory = runtimeDirectory(env), store = defaultClaudeStorePath(env)
  const paths = clientRuntimePaths(directory, "claude", { process: processIdentity, kitty: null })
  await withFileLock(paths.lock, () => withClaudeTerminalLock(directory, store, async () => {
    const current = readClaudeTerminalRuntime(await readRuntimeJSON(paths.state))
    if (!current?.opened || !isDeepStrictEqual(current.binding.process, processIdentity)
      || current.claudeStorePath !== undefined && resolve(current.claudeStorePath) !== resolve(store)
      || current.closedExplicitly || current.exitIntent === "keep") return
    if (await ports.bootID() !== options.bootID || await ports.processExists(options.pid)) return
    const title = await hasOtherLiveClaudeSession(directory, store, current.sessionID, current.binding, ports.alive)
      ? undefined : ports.close(store, current.sessionID)
    // Title and color replace Claude's native footer with the shared summary
    // (resume link + title, no "Archived." label); without a title it stays native.
    await writeRuntimeJSON(paths.state, { ...current, activity: "stopped", ended: true, closedExplicitly: true,
      ...(title ? { exitTitle: title, exitColor: claudeThreadColor(current.sessionID) } : {}),
      autoArchiveTurnID: undefined, autoArchiveUserID: undefined, autoArchiveAssistantID: undefined })
    await unlink(paths.snapshot).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
    await notifyCatalogChange(directory)
  }), 1)
}
