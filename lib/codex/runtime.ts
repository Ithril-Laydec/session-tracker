import { isPendingQuestions } from "../question-state"
import { clientRuntimeInstance, clientRuntimePaths, clearClientRuntime, readRuntimeJSON, writeRuntimeJSON } from "../runtime"
export { runtimeDirectory, ensureRuntime } from "../runtime"
import { basename } from "node:path"
import { findClientBinding, processReader, type ClientBinding, type ProcessReader } from "../process-binding"
export { bindingAlive, processReader, type ProcessReader } from "../process-binding"
import { record } from "../model"
import type { HookActivity } from "./hook-state"

export type CodexBinding = ClientBinding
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

/** Codex's native CLI policy stays in its adapter. */
export const codexBindingMatcher = {
  candidate: (name: string) => name === "codex",
  classify(executable: string, argv: string[]): "interactive" | "unsupported" | undefined {
    if (basename(executable) !== "codex") return
    return isLocalTui(argv.slice(1)) ? "interactive" : "unsupported"
  },
}
export function findCodexBinding(reader: ProcessReader = processReader, from = process.ppid): Promise<CodexBinding | undefined> {
  return findClientBinding(codexBindingMatcher, reader, from)
}

export function runtimeInstance(binding: CodexBinding): string { return clientRuntimeInstance("codex", binding) }
export function runtimePaths(directory: string, binding: CodexBinding) { return clientRuntimePaths(directory, "codex", binding) }

export async function readRuntime(path: string): Promise<CodexRuntime | undefined> {
  try {
    const value: unknown = await readRuntimeJSON(path)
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
      && (value.pendingQuestions === undefined || isPendingQuestions(value.pendingQuestions))
      && record(value.binding) && record(value.binding.process)) return value as unknown as CodexRuntime
  } catch { /* Disposable runtime can be missing after a restart. */ }
}
export function writeRuntime(path: string, value: CodexRuntime): Promise<void> { return writeRuntimeJSON(path, value) }
export function clearRuntime(directory: string, binding: CodexBinding): Promise<void> { return clearClientRuntime(directory, "codex", binding) }
