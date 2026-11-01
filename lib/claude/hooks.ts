import { readClaudeHookActivity, reduceClaudeHookActivity } from "./hook-state"
export { hookActivity } from "./hook-state"
import { basename, isAbsolute } from "node:path"
import { unlink } from "node:fs/promises"
import { createSnapshotPublisher } from "../snapshot"
import {
  findClientBinding,
  processReader,
  bindingAlive,
  requestBoundExit,
  type ProcessReader,
  type ClientBinding,
} from "../process-binding"
import {
  runtimeDirectory,
  clientRuntimeInstance,
  clientRuntimePaths,
  readRuntimeJSON,
  writeRuntimeJSON,
} from "../runtime"
import {
  exitIntentPatch,
  isLocalTrackerCommand,
  openTerminalPatch,
  type ExitIntent,
} from "../lifecycle"
import { record, type Activity } from "../model"
import { withFileLock } from "../file-lock"
import { notifyCatalogChange } from "../catalog-events"
import { claudeHome, defaultClaudeStorePath } from "./paths"
import { mutateClaude, getEntry, putEntry } from "./store"
/** Claude's native CLI policy stays in its adapter. */
export const claudeBindingMatcher = {
  candidate: () => true,
  classify(
    executable: string,
    argv: string[],
  ): "interactive" | "unsupported" | undefined {
    const exe = basename(executable)
    const native =
      exe === "claude" ||
      exe === "claude.exe" ||
      /[/]claude[/]versions[/][0-9][a-zA-Z0-9._-]*$/.test(executable)
    const node =
      exe === "node" &&
      argv.some((arg) => /[/]@anthropic-ai[/]claude-code[/]cli\.js$/.test(arg))
    if (!native && !node) return
    return argv.includes("-p") || argv.includes("--print")
      ? "unsupported"
      : "interactive"
  },
}
export function findClaudeBinding(
  reader: ProcessReader = processReader,
  from = process.ppid,
): Promise<ClientBinding | undefined> {
  return findClientBinding(claudeBindingMatcher, reader, from)
}
export function claudeInstance(binding: ClientBinding) {
  return clientRuntimeInstance("claude", binding)
}
export async function handleClaudeHook(
  input: unknown,
  options: {
    env?: NodeJS.ProcessEnv
    binding?: () => Promise<ClientBinding | undefined>
    now?: () => number
  } = {},
) {
  if (
    !record(input) ||
    input.agent_id !== undefined ||
    typeof input.session_id !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(input.session_id) ||
    typeof input.cwd !== "string" ||
    !isAbsolute(input.cwd)
  )
    return
  const allowed = [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PostToolBatch",
    "PermissionRequest",
    "Notification",
    "Stop",
    "StopFailure",
    "Elicitation",
    "ElicitationResult",
  ]
  if (!allowed.includes(String(input.hook_event_name))) return
  if (
    typeof input.transcript_path === "string" &&
    /[/]subagents[/]/.test(input.transcript_path)
  )
    return
  const env = options.env ?? process.env,
    binding = await (options.binding ?? findClaudeBinding)()
  if (!binding) return
  const directory = runtimeDirectory(env),
    instanceID = claudeInstance(binding),
    store = defaultClaudeStorePath(env),
    id = input.session_id,
    now = (options.now ?? Date.now)()
  const paths = clientRuntimePaths(directory, "claude", binding)
  await withFileLock(paths.lock, async () => {
    let entry = mutateClaude(store, (db) => {
      const previous = getEntry(db, id)
      if (input.hook_event_name === "SessionEnd") {
        if (previous && input.reason === "prompt_input_exit")
          putEntry(db, { ...previous, terminal: "closed" })
        return previous
      }
      const starting =
        (input.hook_event_name === "SessionStart" &&
          input.source !== "compact") ||
        input.hook_event_name === "UserPromptSubmit"
      if (previous?.terminal === "closed" && !starting) return
      // Slash commands expand after UserPromptSubmit; keep must preserve organization.
      // Inspect only the command name transiently; never store prompt text.
      const localCommand = isLocalTrackerCommand(input.prompt)
      const interaction =
        input.hook_event_name === "UserPromptSubmit" && !localCommand
      const activityEvent = [
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "PostToolUseFailure",
        "Stop",
        "StopFailure",
      ].includes(String(input.hook_event_name))
      const row = {
        ...(previous ?? {
          schemaVersion: 1 as const,
          client: "claude" as const,
          sessionID: id,
          lifecycle: "open" as const,
          priority: 0,
          lastActivityAt: null,
          degraded: false,
        }),
        directory: input.cwd as string,
        title:
          typeof input.session_title === "string" && input.session_title.trim()
            ? input.session_title.trim()
            : (previous?.title ?? `Claude · ${basename(input.cwd as string)}`),
        ...openTerminalPatch(interaction),
        ...(activityEvent
          ? {
              lastActivityAt: now,
              updatedAt: now,
            }
          : { updatedAt: previous?.updatedAt ?? now }),
        recovery: {
          ...previous?.recovery,
          claudeHome: claudeHome(env),
          claudeStorePath: store,
        },
      }
      putEntry(db, row)
      return row
    })
    if (input.hook_event_name === "SessionEnd") {
      await unlink(paths.snapshot).catch(() => {})
      await notifyCatalogChange(directory)
      return
    }
    if (!entry) return
    let activity: Activity | null = "stopped"
    try {
      const snapshot = await Bun.file(paths.snapshot).json()
      if (snapshot.observation.sessionID === id)
        activity = snapshot.observation.activity
    } catch {}
    const previous = readClaudeHookActivity(
      await readRuntimeJSON(paths.state),
      id,
      activity,
    )
    const state = reduceClaudeHookActivity(previous, input)
    await writeRuntimeJSON(paths.state, { sessionID: id, ...state })
    const publisher = createSnapshotPublisher({
      directory,
      instanceID,
      claudeHome: claudeHome(env),
      claudeStorePath: store,
      identities: async () => binding,
    })
    await publisher.publish({
      client: "claude",
      sessionID: id,
      directory: entry.directory,
      title: entry.title,
      lifecycle: entry.lifecycle,
      terminal: entry.terminal ?? "open",
      activity: state.activity,
      observedAt: now,
    })
    await notifyCatalogChange(directory)
  })
}
export async function commandClaude(
  action: ExitIntent,
  env = process.env,
  ports = {
    binding: findClaudeBinding,
    alive: bindingAlive,
    exit: (binding: ClientBinding) => requestBoundExit(binding, "Claude"),
  },
) {
  const binding = await ports.binding()
  if (!binding || !(await ports.alive(binding))) return false
  const directory = runtimeDirectory(env)
  const paths = clientRuntimePaths(directory, "claude", binding)
  await withFileLock(paths.lock, async () => {
    const snapshot = await Bun.file(paths.snapshot).json()
    if (
      snapshot.process.pid !== binding.process.pid ||
      snapshot.process.startTicks !== binding.process.startTicks ||
      snapshot.process.bootID !== binding.process.bootID
    )
      throw new Error("La sesión Claude no coincide")
    mutateClaude(defaultClaudeStorePath(env), (db) => {
      const entry = getEntry(db, snapshot.observation.sessionID)
      if (!entry) throw new Error("Conversación Claude no registrada")
      putEntry(db, {
        ...entry,
        ...exitIntentPatch(action),
      })
    })
    await unlink(paths.snapshot)
    await notifyCatalogChange(directory)
  })
  // Release the lock before signaling: SessionEnd hooks may need the same lock.
  if (await ports.alive(binding)) await ports.exit(binding)
  return true
}
