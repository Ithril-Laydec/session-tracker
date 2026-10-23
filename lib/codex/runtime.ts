import { readFile, readlink, mkdir, rename, unlink, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { parseProcStat, type ProcessIdentity } from "../snapshot"
import { record } from "../model"
import type { HookActivity } from "./hook-state"

export interface CodexBinding {
  process: ProcessIdentity
  kitty: ProcessIdentity | null
}
export interface CodexRuntime extends HookActivity {
  schemaVersion: 1
  sessionID: string
  binding: CodexBinding
  opened?: boolean
  closedExplicitly?: boolean
  exitIntent?: "keep"
  ended?: boolean
  autoArchiveTurnID?: string
  exitTitle?: string
  exitColor?: string
  autoArchived?: boolean
  manualArchived?: boolean
}
export interface ProcessReader {
  stat(pid: number): Promise<string>
  exe(pid: number): Promise<string>
  argv(pid: number): Promise<string[]>
  bootID(): Promise<string>
}
export const processReader: ProcessReader = {
  stat: (pid) => readFile(`/proc/${pid}/stat`, "utf8"),
  exe: (pid) => readlink(`/proc/${pid}/exe`),
  argv: async (pid) => (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean),
  bootID: async () => (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
}

const NON_INTERACTIVE = new Set([
  "agents", "exec", "e", "review", "login", "logout", "mcp", "plugin",
  "app-server", "remote-control", "completion", "update", "doctor", "sandbox",
  "debug", "apply", "a", "queue", "archive", "delete", "migrate-rollouts",
  "unarchive", "cloud", "exec-server", "features", "help",
])
const VALUE_OPTIONS = new Set([
  "-c", "--config", "-C", "--cd", "-p", "--profile", "-m", "--model",
  "-s", "--sandbox", "-a", "--ask-for-approval", "--local-provider", "--enable",
  "--disable", "--remote", "--remote-auth-token-env", "--add-dir", "-i", "--image",
])

/** Keep mode detection aligned with bin/codex-tracked; option values are not commands. */
function isLocalTui(args: string[]): boolean {
  let skip = false
  let firstPositional: string | undefined
  for (const arg of args) {
    if (skip) { skip = false; continue }
    if (arg === "--") break
    if (["-h", "--help", "-V", "--version", "--remote"].includes(arg) || arg.startsWith("--remote=")) return false
    if (VALUE_OPTIONS.has(arg)) { skip = true; continue }
    if (!arg.startsWith("-") && firstPositional === undefined) firstPositional = arg
  }
  return firstPositional === undefined || !NON_INTERACTIVE.has(firstPositional)
}

/** Bind to a real ancestor TUI, never a PID supplied by an untrusted prompt or a stale file. */
export async function findCodexBinding(reader: ProcessReader = processReader, from = process.ppid): Promise<CodexBinding | undefined> {
  const bootID = await reader.bootID()
  let pid = from
  let codex: ProcessIdentity | undefined
  let kitty: ProcessIdentity | null = null
  const seen = new Set<number>()
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid)
    let info: ReturnType<typeof parseProcStat>
    try { info = parseProcStat(await reader.stat(pid)) } catch { break }
    if (!codex && info.name === "codex") {
      const executable = basename(await reader.exe(pid)).replace(/ \(deleted\)$/, "")
      const argv = await reader.argv(pid)
      // A shared server cannot establish which terminal invoked a hook.
      if (executable === "codex") {
        if (!isLocalTui(argv.slice(1))) return
        codex = { pid, startTicks: info.startTicks, bootID }
      }
    }
    if (info.name === "kitty") { kitty = { pid, startTicks: info.startTicks, bootID }; break }
    pid = info.parentPID
  }
  return codex ? { process: codex, kitty } : undefined
}

export async function bindingAlive(binding: CodexBinding, reader: ProcessReader = processReader): Promise<boolean> {
  try {
    if (await reader.bootID() !== binding.process.bootID) return false
    const text = await reader.stat(binding.process.pid)
    const state = text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/)[0]
    return !["Z", "X"].includes(state ?? "") && parseProcStat(text).startTicks === binding.process.startTicks
  } catch { return false }
}

export function runtimeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (!env.XDG_RUNTIME_DIR) throw new Error("XDG_RUNTIME_DIR no está disponible")
  return join(env.XDG_RUNTIME_DIR, "opencode-session-tracker-v2")
}
export function runtimeInstance(binding: CodexBinding): string {
  return `codex-${binding.process.pid}-${binding.process.startTicks}`
}
export function runtimePaths(directory: string, binding: CodexBinding) {
  const instance = runtimeInstance(binding)
  return { snapshot: join(directory, `${instance}.json`), state: join(directory, `.${instance}.state`), lock: join(directory, `.${instance}.lock`) }
}

export async function readRuntime(path: string): Promise<CodexRuntime | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"))
    if (record(value) && value.schemaVersion === 1 && typeof value.sessionID === "string"
      && [null, "working", "stopped", "asking"].includes(value.activity as never)
      && (value.opened === undefined || typeof value.opened === "boolean")
      && (value.closedExplicitly === undefined || typeof value.closedExplicitly === "boolean")
      && (value.ended === undefined || typeof value.ended === "boolean")
      && (value.autoArchiveTurnID === undefined || (typeof value.autoArchiveTurnID === "string" && !!value.autoArchiveTurnID))
      && (value.exitTitle === undefined || typeof value.exitTitle === "string")
      && (value.autoArchived === undefined || typeof value.autoArchived === "boolean")
      && (value.manualArchived === undefined || typeof value.manualArchived === "boolean")
      && (value.exitColor === undefined || (typeof value.exitColor === "string" && /^38;2;\d{1,3};\d{1,3};\d{1,3}$/.test(value.exitColor)))
      && (value.exitIntent === undefined || value.exitIntent === "keep")
      && (value.pendingQuestions === undefined || (Array.isArray(value.pendingQuestions)
        && value.pendingQuestions.every((question) => record(question)
          && typeof question.id === "string" && !!question.id && typeof question.async === "boolean")))
      && record(value.binding) && record(value.binding.process)) return value as unknown as CodexRuntime
  } catch { /* Disposable runtime can be missing after a restart. */ }
}
export async function writeRuntime(path: string, value: CodexRuntime): Promise<void> {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`
  try { await writeFile(tmp, JSON.stringify(value), { mode: 0o600 }); await rename(tmp, path) }
  finally { await unlink(tmp).catch(() => {}) }
}
export async function clearRuntime(directory: string, binding: CodexBinding): Promise<void> {
  const paths = runtimePaths(directory, binding)
  for (const path of [paths.snapshot, paths.state]) await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}

export async function ensureRuntime(directory: string) { await mkdir(directory, { recursive: true, mode: 0o700 }) }
