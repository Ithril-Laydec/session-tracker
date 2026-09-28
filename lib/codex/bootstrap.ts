import { lstat } from "node:fs/promises"
import type { RootCatalogRow } from "../catalog"
import { withFileLock } from "../file-lock"
import type { StoredTrackerState } from "../model"
import { createSnapshotPublisher, parseProcStat } from "../snapshot"
import { getCodexRootSession } from "./catalog"
import { codexHome, defaultCodexDatabasePath } from "./paths"
import { bindingAlive, ensureRuntime, findCodexBinding, processReader, runtimeDirectory, runtimeInstance,
  runtimePaths, writeRuntime, type ProcessReader } from "./runtime"
import { updateCodexState } from "./store"

const FLAGS = new Set([
  "--yolo", "--no-daemon", "--no-alt-screen", "--search", "--oss", "--strict-config", "--approve-for-me",
  "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
])
const VALUE_OPTIONS = new Set([
  "-c", "--config", "-C", "--cd", "-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval",
  "--local-provider", "--enable", "--disable", "--add-dir",
])
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

/** Only an explicit local resume without a prompt has a known initial idle state. */
export function explicitResumeSession(args: readonly string[]): string | undefined {
  const positional: string[] = []
  let literal = false
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!
    if (!literal && argument === "--") { literal = true; continue }
    if (!literal && argument.startsWith("-")) {
      if (FLAGS.has(argument)) continue
      const equals = argument.indexOf("=")
      const option = equals === -1 ? argument : argument.slice(0, equals)
      if (!VALUE_OPTIONS.has(option)) return
      const value = equals === -1 ? args[++index] : argument.slice(equals + 1)
      if (!value) return
      // The bootstrap cannot infer a different catalog from CLI config overlays.
      // Profiles, pickers, remote sessions and image/prompt submissions are also
      // deliberately absent from the accepted options above; native hooks handle them.
      if ((option === "-c" || option === "--config") && /^\s*sqlite_home\s*=/.test(value)) return
      continue
    }
    positional.push(argument)
  }
  if (positional.length === 2 && positional[0] === "resume" && UUID.test(positional[1]!)) return positional[1]
}

export interface CodexBootstrapPorts {
  root(databasePath: string, sessionID: string): RootCatalogRow | undefined
  open(databasePath: string, home: string, sessionID: string): Promise<StoredTrackerState>
  now(): number
}
const defaultPorts: CodexBootstrapPorts = {
  root: getCodexRootSession,
  open: (databasePath, home, sessionID) => updateCodexState({
    databasePath, codexHome: home, sessionID, update: () => ({ terminal: "open" }),
  }),
  now: Date.now,
}

/** Establish presence for a wrapper's explicit resume before Codex's deferred hooks. */
export async function bootstrapCodexResume(options: {
  pid: number
  parentPID: number
  startTicks: string
  env?: NodeJS.ProcessEnv
  reader?: ProcessReader
  ports?: CodexBootstrapPorts
}): Promise<boolean> {
  const env = options.env ?? process.env
  if (env.SESSION_TRACKER_INTERNAL_RPC === "1" || !Number.isSafeInteger(options.pid) || options.pid <= 1
    || !Number.isSafeInteger(options.parentPID) || options.parentPID <= 1 || !/^\d+$/.test(options.startTicks)) return false
  const reader = options.reader ?? processReader
  const ports = options.ports ?? defaultPorts
  let parentStart: string
  async function ownedProcess(): Promise<boolean> {
    try {
      const [native, wrapper] = await Promise.all([reader.stat(options.pid), reader.stat(options.parentPID)])
      const info = parseProcStat(native), parent = parseProcStat(wrapper)
      const live = (stat: string) => !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0]!)
      if (!live(native) || !live(wrapper) || info.name !== "codex" || info.parentPID !== options.parentPID
        || info.startTicks !== options.startTicks || (parentStart !== undefined && parent.startTicks !== parentStart)) return false
      parentStart ??= parent.startTicks
      return true
    } catch { return false }
  }
  if (!await ownedProcess()) return false
  const sessionID = explicitResumeSession((await reader.argv(options.pid)).slice(1))
  if (!sessionID) return false
  const binding = await findCodexBinding(reader, options.pid)
  if (!binding || binding.process.pid !== options.pid || binding.process.startTicks !== options.startTicks || !binding.kitty) return false
  const directory = runtimeDirectory(env), paths = runtimePaths(directory, binding)
  await ensureRuntime(directory)
  return withFileLock(paths.lock, async () => {
    // Any prior state wins, even malformed state or an explicit-close marker.
    // A real hook and bootstrap share this lock, so bootstrap can never reset it.
    try { await lstat(paths.state); return false }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    if (!await ownedProcess() || !await bindingAlive(binding, reader)) return false
    const database = defaultCodexDatabasePath(env), home = codexHome(env)
    const root = ports.root(database, sessionID)
    if (!root || root.sessionID !== sessionID || root.degraded) return false
    let state = root
    if (root.terminal !== "open") {
      const stored = await ports.open(database, home, sessionID)
      state = { ...root, ...stored, terminal: stored.terminal ?? root.terminal }
    }
    if (state.terminal !== "open" || !await ownedProcess() || !await bindingAlive(binding, reader)) return false
    await writeRuntime(paths.state, { schemaVersion: 1, sessionID, binding, activity: "stopped", opened: true })
    await createSnapshotPublisher({
      directory, instanceID: runtimeInstance(binding), identities: async () => binding,
      codexHome: home, codexDatabasePath: database,
    }).publish({
      client: "codex", sessionID, directory: root.directory, title: root.title,
      lifecycle: state.lifecycle, terminal: "open", activity: "stopped", observedAt: ports.now(),
    })
    return true
  }, 1)
}
