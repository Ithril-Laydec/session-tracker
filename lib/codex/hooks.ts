import { autoArchiveDecision, commitAutoArchive } from "../auto-archive"
import { openTerminalPatch, exitIntentPatch } from "../lifecycle"
import { readFile, unlink } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type { RootCatalogRow } from "../catalog"
import { withFileLock } from "../file-lock"
import { notifyCatalogChange } from "../catalog-events"
import { requestExit } from "./commands"
import { codexThreadColor } from "./thread-color"
import { type StoredTrackerState } from "../model"
import { createSnapshotPublisher } from "../snapshot"
import { getCodexRootSession, resolveCodexHookThread } from "./catalog"
import { codexHome, defaultCodexDatabasePath } from "./paths"
import { updateCodexState } from "./store"
import { isQuestionReply, parseCodexHook, reduceHookActivity } from "./hook-state"
import { bindingAlive, ensureRuntime, findCodexBinding, readRuntime, runtimeDirectory, runtimeInstance,
  runtimePaths, writeRuntime, type CodexBinding, type CodexRuntime } from "./runtime"

export interface CodexHookPorts {
  binding(): Promise<CodexBinding | undefined>
  alive(binding: CodexBinding): Promise<boolean>
  root(database: string, sessionID: string): RootCatalogRow | undefined
  resolve(database: string, sessionID: string, transcript?: string): string | undefined
  open(database: string, home: string, sessionID: string, interaction: boolean): Promise<StoredTrackerState>
  archive(database: string, home: string, sessionID: string): Promise<StoredTrackerState>
  exit(binding: CodexBinding): Promise<void>
  now(): number
}
const defaultPorts: CodexHookPorts = {
  binding: findCodexBinding,
  alive: bindingAlive,
  root: getCodexRootSession,
  resolve: resolveCodexHookThread,
  open: (databasePath, home, sessionID, interaction) => updateCodexState({
    databasePath, codexHome: home, sessionID,
    update: () => openTerminalPatch(interaction),
  }),
  now: Date.now,
  archive: (databasePath, home, sessionID) => updateCodexState({
    databasePath, codexHome: home, sessionID, update: () => exitIntentPatch("archived"),
  }),
  exit: requestExit,
}

/** Silent, bounded local hooks. Failed observation never changes durable terminal intent. */
export async function handleCodexHook(input: unknown, options: {
  env?: NodeJS.ProcessEnv
  ports?: CodexHookPorts
} = {}): Promise<void> {
  const env = options.env ?? process.env
  if (env.SESSION_TRACKER_INTERNAL_RPC === "1") return
  const hook = parseCodexHook(input)
  if (!hook) return
  const ports = options.ports ?? defaultPorts
  const binding = await ports.binding()
  if (!binding) return
  const directory = runtimeDirectory(env)
  const paths = runtimePaths(directory, binding)
  await ensureRuntime(directory)
  let exitAfterSave = false
  await withFileLock(paths.lock, async () => {
    const previous = await readRuntime(paths.state)
    const database = defaultCodexDatabasePath(env)
    if (hook.hook_event_name === "SessionEnd") {
      if (previous?.sessionID === hook.session_id
        && ports.resolve(database, hook.session_id, hook.transcript_path) === hook.session_id) {
        // SessionEnd alone is ambiguous. Keep the exact binding for the wrapper's
        // verified clean-exit finalizer. A child may share the root's session ID,
        // so its transcript must never retire the principal's presence.
        await writeRuntime(paths.state, { ...previous, autoArchiveTurnID: undefined, ended: true })
        await unlink(paths.snapshot).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
      }
      return
    }
    if (previous?.closedExplicitly || previous?.exitIntent === "keep") return
    const starting = hook.hook_event_name === "SessionStart" && hook.source !== "compact"
    const recovering = previous?.ended === true && previous.sessionID === hook.session_id
    // SessionEnd is a presence hint, not a permanent ban on this conversation.
    // Only a validated new prompt or normal start in the same live TUI recovers
    // it; delayed tools, compaction and explicit exit intents cannot do so.
    const recoveryStart = starting && (hook.source === "startup" || hook.source === "resume")
    if (recovering && hook.hook_event_name !== "UserPromptSubmit" && !recoveryStart) return
    // Tool hooks use the tree ID even for subagents. Validate the exact native
    // rollout path in addition to rejecting agent_id; never read transcript contents.
    if ((hook.hook_event_name !== "SessionStart" || recovering)
      && ports.resolve(database, hook.session_id, hook.transcript_path) !== hook.session_id) return
    if (recovering && (!isDeepStrictEqual(previous.binding, binding) || !await ports.alive(binding))) return
    // Empty new sessions may not be persisted yet. The next hook retries without polling.
    const root = ports.root(database, hook.session_id)
    if (!root) return
    if (recovering && root.degraded) return
    if (previous && previous.sessionID !== hook.session_id && !starting && hook.hook_event_name !== "UserPromptSubmit") return
    const same = previous?.sessionID === hook.session_id ? previous : undefined
    // Codex caps Interrupt hooks at three seconds. A later regular hook can bind
    // an untracked TUI; interruption never starts a durable metadata transaction.
    if (hook.hook_event_name === "Interrupt" && !same?.opened) return
    const home = codexHome(env)
    // Opening or inspecting a conversation only establishes terminal presence.
    // Only explicit input reactivates organization, including after Tab in st.
    // Ordinary tools and automatic compaction are background work, not new input.
    const interaction = hook.hook_event_name === "UserPromptSubmit"
      || (hook.hook_event_name === "PreCompact" && hook.trigger === "manual")
      || (isQuestionReply(hook)
        && (!same?.turnID || !hook.turn_id || same.turnID === hook.turn_id))
    let state = root
    if (!same?.opened || starting || (interaction && (root.lifecycle !== "open" || root.terminal !== "open"))) {
      const stored = await ports.open(database, home, hook.session_id, interaction)
      state = { ...root, ...stored, priority: stored.priority ?? root.priority, terminal: stored.terminal ?? root.terminal }
    }
    const activity = reduceHookActivity(same, hook)
    if (!activity) return
    if (recovering && !await ports.alive(binding)) return
    const runtime: CodexRuntime = {
      schemaVersion: 1, sessionID: hook.session_id, binding, ...activity, opened: true,
    }
    // A new prompt, interruption, compaction or session start invalidates the
    // request. Child hooks have already been rejected by transcript identity.
    const pending = same && isDeepStrictEqual(same.binding, binding) ? same.autoArchiveTurnID : undefined
    const decision = autoArchiveDecision({
      pending, currentTurn: same?.turnID, stopTurn: hook.turn_id,
      stop: hook.hook_event_name === "Stop",
      cancel: ["UserPromptSubmit", "Interrupt", "SessionStart", "PreCompact"].includes(hook.hook_event_name),
      final: hook.autoArchiveFinal === true, activity: activity.activity,
      healthy: !!pending && hook.hook_event_name === "Stop" && !root.degraded && !!same && isDeepStrictEqual(same.binding, binding) && await ports.alive(binding),
    })
    if (decision === "archive") {
      await commitAutoArchive({ archive: () => ports.archive(database, home, hook.session_id),
        statePath: paths.state, snapshotPath: paths.snapshot, directory,
        closedRuntime: { ...runtime, closedExplicitly: true, autoArchived: true,
          exitTitle: root.title, exitColor: codexThreadColor(hook.session_id) },
      })
      exitAfterSave = true
      return
    }
    if (decision === "preserve") runtime.autoArchiveTurnID = pending
    const observation = {
      client: "codex" as const, sessionID: hook.session_id, directory: root.directory, title: root.title,
      lifecycle: state.lifecycle, terminal: state.terminal ?? "open", activity: activity.activity,
      observedAt: ports.now(),
    }
    await writeRuntime(paths.state, runtime)
    try {
      const old = JSON.parse(await readFile(paths.snapshot, "utf8"))
      if (JSON.stringify({ ...old.observation, observedAt: 0 }) === JSON.stringify({ ...observation, observedAt: 0 })) return
    } catch { /* Missing/invalid disposable snapshot is replaced below. */ }
    await createSnapshotPublisher({
      directory, instanceID: runtimeInstance(binding), identities: async () => binding,
      codexHome: home, codexDatabasePath: database,
    }).publish(observation)
  }, 1)
  // Release the runtime lock before SIGTERM; late hooks see closedExplicitly.
  if (exitAfterSave) await ports.exit(binding)
}
