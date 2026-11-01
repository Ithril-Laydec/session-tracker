import { openTerminalPatch, closeTerminalPatch } from "./lifecycle"
import {
  METADATA_KEY, activityFor, isLifecycle, readState, record,
  type Lifecycle, type Observation, type SessionSource, type TrackerState,
} from "./model"

export interface Tracker {
  open(sessionID: string): Promise<TrackerState>
  close(sessionID: string, lifecycle?: Lifecycle): Promise<TrackerState>
  setLifecycle(sessionID: string, lifecycle: Lifecycle): Promise<TrackerState>
  observe(sessionID: string): Promise<Observation>
}

/** Each explicit mutation rereads metadata; no heartbeat writes to the conversation DB. */
export function createTracker(source: SessionSource, now: () => number = Date.now): Tracker {
  const queues = new Map<string, Promise<unknown>>()
  function mutate(sessionID: string, change: (state: TrackerState) => TrackerState): Promise<TrackerState> {
    const previous = queues.get(sessionID) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      const session = await source.get(sessionID)
      if (session.id !== sessionID) throw new Error("Session identity mismatch")
      const state = readState(session)
      const updated = change(state)
      const raw = session.metadata?.[METADATA_KEY]
      if (record(raw) && raw.sessionID === sessionID && raw.schemaVersion === 1
        && raw.lifecycle === updated.lifecycle && raw.terminal === updated.terminal) return updated
      await source.updateMetadata(sessionID, {
        ...session.metadata,
        [METADATA_KEY]: {
          ...(record(raw) && raw.sessionID === sessionID ? raw : {}), ...updated,
        },
      })
      return updated
    })
    queues.set(sessionID, next)
    // Keep rejection handled without replacing the promise returned to the caller.
    void next.finally(() => {
      if (queues.get(sessionID) === next) queues.delete(sessionID)
    }).catch(() => {})
    return next
  }
  return {
    open: (id) => mutate(id, (state) => ({ ...state, ...openTerminalPatch() })),
    close: (id, lifecycle) => {
      if (lifecycle !== undefined && !isLifecycle(lifecycle)) return Promise.reject(new Error("Invalid lifecycle"))
      return mutate(id, (state) => ({ ...state, ...closeTerminalPatch(lifecycle) }))
    },
    setLifecycle: (id, lifecycle) => {
      if (!isLifecycle(lifecycle)) return Promise.reject(new Error("Invalid lifecycle"))
      return mutate(id, (state) => ({ ...state, lifecycle }))
    },
    async observe(sessionID) {
      // Complete local pending mutations before taking a view. Independent readers never write.
      await queues.get(sessionID)
      const session = await source.get(sessionID)
      if (session.id !== sessionID) throw new Error("Session identity mismatch")
      const state = readState(session)
      const base = { sessionID, directory: session.directory, title: session.title,
        lifecycle: state.lifecycle, terminal: state.terminal }
      try {
        const live = await source.live()
        return { ...base, activity: activityFor(sessionID, live), observedAt: now() }
      } catch {
        // Do not store last-known 'working' as a current fact or convert API errors to idle.
        return { ...base, activity: null, observedAt: now(), error: "Live state unavailable" }
      }
    },
  }
}
