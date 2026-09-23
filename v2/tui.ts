import type { TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createTracker } from "./lib/tracker"
import { makeSource } from "./lib/source"
import { createSnapshotPublisher } from "./lib/snapshot"
import { watchRoute } from "./lib/reactive-route"
import { createTuiController, installTrackedExit, resolveRootSession, type PublisherPort, type TrackerPort } from "./lib/tui-controller"
import { readState, type Observation, type SessionSource } from "./lib/model"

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
  const exit = installTrackedExit(api.keymap, () => controller.close(), report)
  let routeVersion = 0
  let lastRouteID: string | undefined
  let resolving = false
  let selectionInvalidated = false

  function routeID(): string | undefined {
    const route = api.route.current
    return route.name === "session" && typeof route.params?.sessionID === "string" ? route.params.sessionID : undefined
  }

  async function checkRoute(force = false) {
    if (disposed) return
    const id = routeID()
    if (id === lastRouteID && !force) return
    const changed = id !== lastRouteID
    if (changed) stopRetry()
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
    } catch (error) {
      if (disposed || version !== routeVersion) return
      // Reconnection can invalidate the session cache without changing the route.
      await controller.pauseSelection(true).catch(report)
      retry()
      report(error)
    } finally {
      if (version === routeVersion) {
        resolving = false
        if (selectionInvalidated) refreshActivity()
      }
    }
  }

  const commands = api.keymap.registerLayer({
    commands: [
      {
        name: "session-tracker.open",
        namespace: "palette",
        title: "Mark conversation open",
        category: "Session tracker",
        slashName: "tracker-open",
        run: async () => { try { await controller.setLifecycle("open") } catch (error) { report(error) } },
      },
      ...(["archived", "stashed"] as const).map((lifecycle) => ({
        name: `session-tracker.${lifecycle}`,
        namespace: "palette",
        title: lifecycle === "archived" ? "Archive conversation and quit" : "Stash conversation and quit",
        category: "Session tracker",
        slashName: lifecycle === "archived" ? "archive" : "stash",
        run: (context: Parameters<typeof exit.quit>[0]) => exit.quit(context, () => controller.close(lifecycle)),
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
  const events = (["session.status", "permission.asked", "permission.replied", "question.asked", "question.replied", "question.rejected"] as const)
    .map((type) => api.event.on(type, (event) => {
      if (event.properties.sessionID !== controller.current()) return
      refreshActivity()
    }))
  events.push(
    api.event.on("session.updated", (event) => {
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

export default { id: "session-tracker-v2", tui: (api) => startSessionTracker(api) } satisfies TuiPluginModule
