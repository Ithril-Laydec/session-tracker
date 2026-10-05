import { readFile, unlink } from "node:fs/promises"
import type { RootCatalogRow } from "../catalog"
import { withFileLock } from "../file-lock"
import { type StoredTrackerState } from "../model"
import { createSnapshotPublisher } from "../snapshot"
import { getCodexRootSession, resolveCodexHookThread } from "./catalog"
import { codexHome, defaultCodexDatabasePath } from "./paths"
import { updateCodexState } from "./store"
import { isQuestionReply, parseCodexHook, reduceHookActivity } from "./hook-state"
import { ensureRuntime, findCodexBinding, readRuntime, runtimeDirectory, runtimeInstance,
  runtimePaths, writeRuntime, type CodexBinding, type CodexRuntime } from "./runtime"

export interface CodexHookPorts {
  binding(): Promise<CodexBinding | undefined>
  root(database: string, sessionID: string): RootCatalogRow | undefined
  resolve(database: string, sessionID: string, transcript?: string): string | undefined
  open(database: string, home: string, sessionID: string, interaction: boolean): Promise<StoredTrackerState>
  now(): number
}
const defaultPorts: CodexHookPorts = {
  binding: findCodexBinding,
  root: getCodexRootSession,
  resolve: resolveCodexHookThread,
  open: (databasePath, home, sessionID, interaction) => updateCodexState({
    databasePath, codexHome: home, sessionID,
    update: () => ({ terminal: "open", ...(interaction ? { lifecycle: "open" } : {}) }),
  }),
  now: Date.now,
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
  await withFileLock(paths.lock, async () => {
    const previous = await readRuntime(paths.state)
    if (hook.hook_event_name === "SessionEnd") {
      if (previous?.sessionID === hook.session_id) {
        // SessionEnd alone is ambiguous. Keep the exact binding for the wrapper's
        // verified clean-exit finalizer, and prevent queued hooks from reviving it.
        await writeRuntime(paths.state, { ...previous, ended: true })
        await unlink(paths.snapshot).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
      }
      return
    }
    if (previous?.closedExplicitly || previous?.exitIntent === "keep"
      || (previous?.ended && previous.sessionID === hook.session_id)) return
    const database = defaultCodexDatabasePath(env)
    // Tool hooks use the tree ID even for subagents. Validate the exact native
    // rollout path in addition to rejecting agent_id; never read transcript contents.
    if (hook.hook_event_name !== "SessionStart"
      && ports.resolve(database, hook.session_id, hook.transcript_path) !== hook.session_id) return
    // Empty new sessions may not be persisted yet. The next hook retries without polling.
    const root = ports.root(database, hook.session_id)
    if (!root) return
    const starting = hook.hook_event_name === "SessionStart" && hook.source !== "compact"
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
    const runtime: CodexRuntime = {
      schemaVersion: 1, sessionID: hook.session_id, binding, ...activity, opened: true,
    }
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
}
