import type { TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createTracker } from "./lib/tracker"
import { makeSource } from "./lib/source"
import { createSnapshotPublisher } from "./lib/snapshot"
// OpenTUI only rewrites this module to the host's reactive Solid runtime with an explicit extension.
import { watchRoute } from "./lib/reactive-route.ts"
import { createTuiController, installTrackedExit, resolveRootSession, type PublisherPort, type TrackerPort } from "./lib/tui-controller"
import { readState, type Observation, type SessionSource } from "./lib/model"
import { interactionSession } from "./lib/interaction-command"

export interface TuiDependencies {
  source?: SessionSource
  tracker?: TrackerPort
  publisher?: PublisherPort
  watchRoute?: (read: () => string | undefined, changed: () => void) => () => void
  later?: (milliseconds: number, callback: () => void) => () => void
}

export async function startSessionTracker(api: TuiPluginApi, dependencies: TuiDependencies = {}): Promise<void> {
  const source = dependencies.source ?? makeSource(api.client)
  const later = dependencies.later ?? ((milliseconds, callback) => {
    const timer = setTimeout(callback, milliseconds)
    return () => clearTimeout(timer)
  })
  let disposed = false
  let cancelRetry: (() => void) | undefined
  let retryDelay = 1_000
  let lastSessionFingerprint: string | undefined
  function fingerprint(value: Pick<Observation, "sessionID" | "title" | "directory" | "lifecycle" | "terminal">) {
    return JSON.stringify([value.sessionID, value.title, value.directory, value.lifecycle, value.terminal])
  }
  function stopRetry() {
    cancelRetry?.()
    cancelRetry = undefined
    retryDelay = 1_000
  }
  function retry() {
    if (disposed || cancelRetry) return
    cancelRetry = later(retryDelay, () => {
      cancelRetry = undefined
      if (!disposed) void checkRoute(true)
    })
    retryDelay = Math.min(retryDelay * 2, 30_000)
  }
  const controller = createTuiController(
    dependencies.tracker ?? createTracker(source),
    dependencies.publisher ?? createSnapshotPublisher(),
    (observation) => {
      lastSessionFingerprint = fingerprint(observation)
      if (observation.activity === null) retry(); else stopRetry()
    },
  )
  const report = (error: unknown) => {
    if (disposed) return
    api.ui.toast({
      title: "Session tracker",
      message: error instanceof Error ? error.message : String(error),
      variant: "error",
    })
  }
  const exit = installTrackedExit(api.keymap, () => onVisibleRoute(() => controller.close()), report)
  let routeVersion = 0
  let lastRouteID: string | undefined
  let resolving = false
  let selectionInvalidated = false
  let pendingInteraction: { sessionID: string; routeID: string | undefined } | undefined

  function routeID(): string | undefined {
    const route = api.route.current
    return route.name === "session" && typeof route.params?.sessionID === "string" ? route.params.sessionID : undefined
  }

  async function checkRoute(force = false, propagateError = false): Promise<number | undefined> {
    if (disposed) return
    const id = routeID()
    if (id === lastRouteID && !force) return
    const changed = id !== lastRouteID
    if (changed) stopRetry()
    if (changed && pendingInteraction && id !== pendingInteraction.sessionID && id !== pendingInteraction.routeID) {
      pendingInteraction = undefined
    }
    lastRouteID = id
    resolving = true
    selectionInvalidated = false
    const version = ++routeVersion
    try {
      await controller.pauseSelection(changed && controller.current() !== undefined)
      if (disposed || version !== routeVersion || routeID() !== id) return
      const selected = id ? api.state.session.get(id) ?? await source.get(id) : undefined
      const session = selected ? await resolveRootSession(selected, async (parentID) => {
        if (disposed || version !== routeVersion || routeID() !== id) throw new Error("Conversation selection changed")
        return api.state.session.get(parentID) ?? source.get(parentID)
      }) : undefined
      if (disposed || version !== routeVersion || routeID() !== id) return
      await controller.select(session)
      if (!disposed && version === routeVersion && routeID() === id) {
        await flushInteraction()
        return version
      }
    } catch (error) {
      if (disposed || version !== routeVersion) return
      // Reconnection can invalidate the session cache without changing the route.
      await controller.pauseSelection(true).catch(report)
      retry()
      if (propagateError) throw error
      report(error)
    } finally {
      if (version === routeVersion) {
        resolving = false
        if (selectionInvalidated) refreshActivity()
      }
    }
  }

  async function onVisibleRoute(action: () => Promise<void>): Promise<void> {
    // Commands must resolve the visible conversation even if its reactive route
    // notification was missed. Never use the previous root after navigation.
    const id = routeID()
    const version = await checkRoute(true, true)
    if (disposed || version === undefined || version !== routeVersion || routeID() !== id) {
      throw new Error("Conversation changed while loading; run the command again")
    }
    return action()
  }

  const commands = api.keymap.registerLayer({
    commands: [
      {
        name: "session-tracker.open",
        namespace: "palette",
        title: "Mark conversation open",
        category: "Session tracker",
        slashName: "tracker-open",
        run: async () => { try { await onVisibleRoute(() => controller.setLifecycle("open")) } catch (error) { report(error) } },
      },
      ...(["archived", "stashed"] as const).map((lifecycle) => ({
        name: `session-tracker.${lifecycle}`,
        namespace: "palette",
        title: lifecycle === "archived" ? "Archive conversation and quit" : "Stash conversation and quit",
        category: "Session tracker",
        slashName: lifecycle === "archived" ? "archive" : "stash",
        run: (context: Parameters<typeof exit.quit>[0]) => exit.quit(context, () => onVisibleRoute(() => controller.close(lifecycle))),
      })),
      {
        name: "session-tracker.close",
        namespace: "palette",
        title: "Close conversation in this terminal and quit",
        category: "Session tracker",
        slashName: "tracker-close",
        run: exit.quit,
      },
    ],
  })

  function refreshActivity() {
    if (disposed) return
    if (resolving) {
      // An event may race the initial read; take a fresh view once selection settles.
      selectionInvalidated = true
      return
    }
    void controller.invalidateActivity().catch((error) => { report(error); retry() })
  }
  function recoverRoute(): boolean {
    if (disposed) return true
    if (routeID() === lastRouteID) return false
    void checkRoute()
    return true
  }
  function flushInteraction(): Promise<void> {
    if (!pendingInteraction || !controller.current()) return Promise.resolve()
    const { sessionID } = pendingInteraction
    pendingInteraction = undefined
    return controller.interact(sessionID)
  }
  function userInteraction(sessionID: string) {
    if (disposed) return
    const visible = routeID()
    // A newly created conversation can send its hook before navigating from home.
    // Other sessions, including subagents, must not reactivate the selected root.
    if (visible !== undefined && sessionID !== visible && sessionID !== controller.current()) return
    if (visible === undefined && controller.current() !== undefined) return
    pendingInteraction = { sessionID, routeID: visible }
    if (recoverRoute() || resolving) return
    void flushInteraction().catch(report)
  }
  const events = (["session.status", "permission.asked", "permission.replied", "question.asked", "question.replied", "question.rejected"] as const)
    .map((type) => api.event.on(type, (event) => {
      if (type === "permission.replied" || type === "question.replied" || type === "question.rejected") {
        userInteraction(event.properties.sessionID)
      }
      if (recoverRoute()) return
      if (event.properties.sessionID !== controller.current()) return
      refreshActivity()
    }))
  events.push(
    api.event.on("tui.command.execute", (event) => {
      const sessionID = interactionSession(event.properties.command)
      if (sessionID !== undefined) userInteraction(sessionID)
    }),
    api.event.on("session.updated", (event) => {
      if (recoverRoute()) return
      const session = event.properties.info
      if (session.id !== controller.current()) return
      try {
        if (fingerprint({ ...session, ...readState(session), sessionID: session.id }) === lastSessionFingerprint) return
        refreshActivity()
      } catch (error) {
        report(error)
        void controller.pauseSelection(true).catch(report)
        retry()
      }
    }),
    api.event.on("session.deleted", (event) => {
      if (recoverRoute()) return
      if (event.properties.info.id !== controller.current()) return
      stopRetry()
      void controller.select(undefined).catch(report)
    }),
    api.event.on("server.connected", () => { void checkRoute(true) }),
    api.event.on("server.instance.disposed", () => { void checkRoute(true) }),
  )
  const stopRouteWatcher = (dependencies.watchRoute ?? watchRoute)(routeID, () => { void checkRoute() })
  api.lifecycle.onDispose(async () => {
    disposed = true
    routeVersion++
    stopRouteWatcher()
    stopRetry()
    events.forEach((off) => off())
    commands()
    exit.dispose()
    // Plugin reload, crashes, signals and application disposal never mean deliberate closure.
    await controller.dispose()
  })
  await checkRoute()
}

export default { id: "session-tracker", tui: (api) => startSessionTracker(api) } satisfies TuiPluginModule
