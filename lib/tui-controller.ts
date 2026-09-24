import type { Lifecycle, Observation, SourceSession, TrackerState } from "./model"
import type { Command, CommandContext, Keymap, KeymapEvent } from "@opentui/keymap"

export interface TrackerPort {
  open(sessionID: string): Promise<TrackerState>
  close(sessionID: string, lifecycle?: Lifecycle): Promise<TrackerState>
  setLifecycle(sessionID: string, lifecycle: Lifecycle): Promise<TrackerState>
  observe(sessionID: string): Promise<Observation>
}

export interface PublisherPort {
  publish(observation: Observation): Promise<void>
  clear(): Promise<void>
  remove(): Promise<void>
}

export async function resolveRootSession(
  session: SourceSession,
  get: (sessionID: string) => Promise<SourceSession>,
): Promise<SourceSession> {
  const seen = new Set<string>()
  for (let depth = 0; depth < 16; depth++) {
    if (seen.has(session.id)) throw new Error("Conversation parent chain contains a cycle")
    seen.add(session.id)
    if (!session.parentID) return session
    const expected = session.parentID
    session = await get(expected)
    if (session.id !== expected) throw new Error("Conversation parent identity mismatch")
  }
  throw new Error("Conversation parent chain is too deep")
}

/** Serializes writes from one TUI and discards observations for a superseded route. */
export function createTuiController(tracker: TrackerPort, publisher: PublisherPort, observed?: (observation: Observation) => void) {
  let current: string | undefined
  let revision = 0
  let rootRevision = 0
  let opened = false
  let disposed = false
  let selecting = false
  let quitting = false
  let pendingRefresh: Promise<void> | undefined
  let queue = Promise.resolve()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation)
    queue = result.then(() => {}, () => {})
    return result
  }

  function relevant(sessionID: string, version: number): boolean {
    return !disposed && !selecting && !quitting && current === sessionID && revision === version
  }

  async function observe(sessionID: string, version: number) {
    let observation: Observation
    try {
      observation = await tracker.observe(sessionID)
    } catch (error) {
      // Event-driven snapshots have no age-based expiry; an unavailable read must
      // explicitly remove any previous fact rather than leaving it visible forever.
      if (relevant(sessionID, version)) await publisher.clear()
      throw error
    }
    if (relevant(sessionID, version)) {
      await publisher.publish(observation)
      if (relevant(sessionID, version)) observed?.(observation)
    }
  }

  function refresh(): Promise<void> {
    if (pendingRefresh) return pendingRefresh
    if (!current || disposed || selecting || quitting) return Promise.resolve()
    const sessionID = current
    const version = revision
    const result = enqueue(async () => {
      if (!relevant(sessionID, version)) return
      if (!opened) {
        await tracker.open(sessionID)
        if (!relevant(sessionID, version)) return
        opened = true
      }
      await observe(sessionID, version)
    })
    pendingRefresh = result
    const clear = () => { if (pendingRefresh === result) pendingRefresh = undefined }
    void result.then(clear, clear)
    return result
  }

  return {
    current: () => current,
    /** A route lookup is in flight; don't publish the old route or quit the wrong session. */
    pauseSelection(clear = false): Promise<void> {
      if (disposed || quitting) return Promise.resolve()
      selecting = true
      revision++
      pendingRefresh = undefined
      return clear ? publisher.clear() : Promise.resolve()
    },
    select(session?: { id: string; parentID?: string }): Promise<void> {
      if (disposed || quitting) return Promise.resolve()
      selecting = false
      // Inspecting a subagent never changes the root being tracked.
      if (session?.parentID) return refresh()
      if (current === session?.id) return refresh()
      current = session?.id
      rootRevision++
      opened = false
      revision++
      pendingRefresh = undefined
      // Publisher operations are serialized too: clear any old display immediately,
      // including a publish already in progress, before showing the new root.
      return publisher.clear().then(refresh)
    },
    refresh,
    invalidateActivity(): Promise<void> {
      if (disposed || selecting || quitting || !current) return Promise.resolve()
      revision++
      pendingRefresh = undefined
      return refresh()
    },
    /** A confirmed user action on the root, never a status/history notification. */
    interact(sessionID: string): Promise<void> {
      if (disposed || selecting || quitting || current !== sessionID) return Promise.resolve()
      const rootVersion = rootRevision
      revision++
      pendingRefresh = undefined
      return enqueue(async () => {
        // A deliberate close takes precedence over an interaction still queued.
        if (disposed || selecting || quitting || current !== sessionID || rootRevision !== rootVersion) return
        await tracker.setLifecycle(sessionID, "open")
        const version = revision
        if (relevant(sessionID, version)) await observe(sessionID, version)
      })
    },
    setLifecycle(lifecycle: Lifecycle): Promise<void> {
      if (disposed || selecting || quitting || !current) return Promise.reject(new Error("Select a root conversation first"))
      const sessionID = current
      const version = revision
      return enqueue(async () => {
        if (disposed) return
        await tracker.setLifecycle(sessionID, lifecycle)
        if (relevant(sessionID, version)) await observe(sessionID, version)
      })
    },
    /** Only call from a deliberate quit command. Failed persistence keeps the TUI open. */
    close(lifecycle?: Lifecycle): Promise<void> {
      if (disposed) return Promise.reject(new Error("Session tracker is disposed"))
      if (selecting) return Promise.reject(new Error("Wait for the conversation to finish loading"))
      if (quitting) return Promise.reject(new Error("Session close is already in progress"))
      if (lifecycle !== undefined && !current) return Promise.reject(new Error("Select a root conversation first"))
      quitting = true
      revision++
      pendingRefresh = undefined
      const sessionID = current
      return enqueue(async () => {
        try {
          if (sessionID) await tracker.close(sessionID, lifecycle)
        } catch (error) {
          quitting = false
          throw error
        }
      })
    },
    dispose(): Promise<void> {
      if (disposed) return queue
      disposed = true
      revision++
      pendingRefresh = undefined
      return enqueue(() => publisher.remove())
    },
  }
}

export function isGlobalExit(command: { name: string; slashName?: unknown }): boolean {
  // Permission/question widgets also register app.exit to reject the current request.
  return command.name === "app.exit" && command.slashName === "exit"
}

/** Public keymap APIs only. A transformer handles future layers; an overlay handles the current global command. */
export function installTrackedExit<Target extends object, Event extends KeymapEvent>(
  keymap: Keymap<Target, Event>,
  beforeQuit: () => Promise<void>,
  report: (error: unknown) => void,
) {
  let active = true
  let quitting = false
  let removeOverlay: (() => void) | undefined
  const originalRuns = new Map<Command<Target, Event>["run"], Command<Target, Event>["run"]>()

  async function quit(command: Command<Target, Event>, context: CommandContext<Target, Event>, prepare = beforeQuit) {
    if (quitting) return
    quitting = true
    try {
      await prepare()
    } catch (error) {
      quitting = false
      report(error)
      return
    }
    return (originalRuns.get(command.run) ?? command.run)(context)
  }

  const removeTransformer = keymap.appendCommandTransformer((command, context) => {
    if (!isGlobalExit(command)) return
    const run: typeof command.run = (input) => active ? quit(command, input) : command.run(input)
    originalRuns.set(run, command.run)
    context.add({ ...command, run })
    context.skipOriginal()
  })

  function ensureOverlay() {
    if (!active || removeOverlay) return
    const command = keymap.getCommands({ visibility: "reachable", filter: { name: "app.exit" } })[0]
    // Never shadow an already-active permission/question widget's app.exit.
    if (!command || !isGlobalExit(command) || originalRuns.has(command.run)) return
    removeOverlay = keymap.registerLayer({ commands: [command] })
  }

  const removeListener = keymap.on("state", ensureOverlay)
  ensureOverlay()
  return {
    async quit(context: CommandContext<Target, Event>, prepare = beforeQuit) {
      const command = keymap.getCommands({ visibility: "registered", filter: { name: "app.exit" } }).find(isGlobalExit)
      if (!command) {
        report(new Error("OpenCode's global exit command is unavailable"))
        return
      }
      return quit(command, context, prepare)
    },
    dispose() {
      active = false
      removeListener()
      removeOverlay?.()
      removeTransformer()
      // Already-compiled upstream layers retain the wrapper; its active guard restores original behavior.
    },
  }
}
