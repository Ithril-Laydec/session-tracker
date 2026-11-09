import { createHash } from "node:crypto"
import { readdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parseSnapshot } from "../desktop"
import { withFileLock } from "../file-lock"
import { record } from "../model"
import { bindingAlive, type ClientBinding, type ProcessIdentity } from "../process-binding"
import { clientRuntimePaths, readRuntimeJSON } from "../runtime"
import { verifiedClaudeRuntime, type ClaudeArchiveRuntime } from "./auto-archive"

export interface ClaudeTerminalRuntime extends ClaudeArchiveRuntime {
  schemaVersion: 1
  opened: boolean
  claudeStorePath?: string
  endReason?: string
}

export function isExplicitClaudeEnd(reason: unknown): reason is string {
  return typeof reason === "string" && ["clear", "resume", "logout", "prompt_input_exit"].includes(reason)
}

/** Always acquire the owner's process lock before this shared terminal lock. */
export function withClaudeTerminalLock<T>(directory: string, store: string, action: () => Promise<T> | T): Promise<T> {
  const key = createHash("sha256").update(resolve(store)).digest("hex")
  return withFileLock(join(directory, `.claude-terminal-${key}.lock`), action)
}

function identity(raw: unknown): raw is ProcessIdentity {
  return record(raw) && Number.isSafeInteger(raw.pid) && Number(raw.pid) > 1
    && typeof raw.startTicks === "string" && /^\d+$/.test(raw.startTicks)
    && typeof raw.bootID === "string" && /^[a-zA-Z0-9-]{1,128}$/.test(raw.bootID)
}

/** Validate runtime read without already knowing its terminal/Kitty binding. */
export function readClaudeTerminalRuntime(raw: unknown): ClaudeTerminalRuntime | undefined {
  if (!record(raw) || !record(raw.binding) || !identity(raw.binding.process)
    || !(raw.binding.kitty === null || identity(raw.binding.kitty))
    || typeof raw.sessionID !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(raw.sessionID)
    || !(raw.exitIntent === undefined || raw.exitIntent === "keep")
    || !(raw.claudeStorePath === undefined || typeof raw.claudeStorePath === "string" && isAbsolute(raw.claudeStorePath))
    || !(raw.endReason === undefined || typeof raw.endReason === "string")) return
  const binding = raw.binding as unknown as ClientBinding
  return verifiedClaudeRuntime(raw, binding) as ClaudeTerminalRuntime | undefined
}

async function sameStore(directory: string, store: string, current: ClaudeTerminalRuntime): Promise<boolean> {
  if (current.claudeStorePath !== undefined) return resolve(current.claudeStorePath) === resolve(store)
  const snapshot = parseSnapshot(await readRuntimeJSON(clientRuntimePaths(directory, "claude", current.binding).snapshot))
  if (snapshot?.observation.client === "claude" && snapshot.observation.sessionID === current.sessionID
    && isDeepStrictEqual(snapshot.process, current.binding.process)
    && isDeepStrictEqual(snapshot.kitty, current.binding.kitty) && snapshot.claudeStorePath)
    return resolve(snapshot.claudeStorePath) === resolve(store)
  // Legacy states predate claudeStorePath. The ordinary store is directly in
  // Claude's home, alongside projects/<directory>/<principal session>.jsonl.
  if (basename(store) !== "session-tracker.sqlite" || typeof current.transcriptPath !== "string"
    || !isAbsolute(current.transcriptPath) || basename(current.transcriptPath) !== `${current.sessionID}.jsonl`) return false
  const path = relative(join(dirname(store), "projects"), current.transcriptPath)
  return !path.startsWith("../") && !isAbsolute(path) && path.split("/").length === 2
}

/** An already registered live owner preserves shared recovery intent. */
export async function hasOtherLiveClaudeSession(
  directory: string,
  store: string,
  sessionID: string,
  binding: ClientBinding,
  alive: (binding: ClientBinding) => Promise<boolean> = bindingAlive,
): Promise<boolean> {
  let names: string[]
  try { names = await readdir(directory) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error }
  for (const name of names) {
    if (!/^\.claude-\d+-\d+\.state$/.test(name)) continue
    const current = readClaudeTerminalRuntime(await readRuntimeJSON(join(directory, name)))
    if (!current?.opened || current.sessionID !== sessionID || current.closedExplicitly || current.exitIntent === "keep"
      || isDeepStrictEqual(current.binding.process, binding.process)
      || basename(clientRuntimePaths(directory, "claude", current.binding).state) !== name
      || current.ended && isExplicitClaudeEnd(current.endReason)) continue
    if (await sameStore(directory, store, current) && await alive(current.binding)) return true
  }
  return false
}
