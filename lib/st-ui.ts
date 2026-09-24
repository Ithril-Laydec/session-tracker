import { clientOf, sessionKey, type Client } from "./client"
import { filterListing, sortListing, type ListingFilters, type ListingRow } from "./listing"
import { fit, formatListing } from "./st-format"
import { renderChrome, renderCount, renderMore } from "./st-chrome"
export { formatListing, terminalText, formatActivityTime, compactPath, type FormatListingOptions } from "./st-format"

/** Text keys are passed as their text; navigation/control keys use these semantic names. */
export type UIKey = "up" | "down" | "alt-up" | "alt-down" | "tab" | "home" | "end" | "enter" | "escape" | "backspace" | "ctrl-c" | "resize" | (string & {})
export interface ListingTerminal {
  enter(): void | Promise<void>
  exit(): void | Promise<void>
  render(text: string): void
  columns(): number
  rows(): number
}
export interface ListingUIOptions extends ListingFilters {
  cwd: string
  load(): Promise<ListingRow[]>
  keys: AsyncIterable<UIKey>
  terminal: ListingTerminal
  subscribe?: (refresh: () => void) => () => void
  warning?: () => string
  /** Callback IDs are sessionKey values; selections below retain the native ID and client. */
  cycleLifecycle?: (sessionID: string) => Promise<void>
  adjustPriority?: (sessionID: string, direction: "up" | "down", rows: readonly ListingRow[]) => Promise<void>
  loadActivity?: (sessionIDs: readonly string[]) => Promise<Record<string, number | null>>
}
export interface ListingSelection { client?: Client; sessionID: string; directory: string; moveDirectory?: true }

type UIEvent = { kind: "key"; key: UIKey } | { kind: "refresh" } | { kind: "rows"; rows: ListingRow[] }
  | { kind: "load-error"; error: unknown } | { kind: "fatal"; error: unknown } | { kind: "end" }
  | { kind: "mutation-done" } | { kind: "mutation-error"; error: unknown }
  | { kind: "activity"; generation: number; versions: readonly { sessionID: string; signature: string }[]; dates?: Record<string, number | null>; error?: unknown }

/** Terminal effects and input are injected; no process is launched while raw mode is active. */
export async function runListingUI(options: ListingUIOptions): Promise<ListingSelection | null> {
  const { terminal } = options
  const events: UIEvent[] = []
  let wake: (() => void) | undefined
  let closed = false
  let unsubscribe: (() => void) | undefined
  let iterator: AsyncIterator<UIKey> | undefined
  const enqueue = (event: UIEvent) => {
    if (closed) return
    // Filesystem watchers can deliver several events for one transaction.
    if (event.kind === "refresh" && events.some((pending) => pending.kind === "refresh")) return
    events.push(event)
    wake?.()
    wake = undefined
  }
  let rows: ListingRow[] = []
  let filtered: ListingRow[] = []
  let selected = 0
  let offset = 0
  let all = options.all ?? false
  let project = options.project
  let search = options.search ?? ""
  let searching = false
  let priorityMode = false
  let mutating = false
  let loading = false
  let loaded = false
  let refreshPending = false
  let error = ""
  let mutationError = ""
  let activityError = ""
  let activityLoading = false
  let activityGeneration = 0
  const activitySignature = (row: ListingRow) => `${row.updatedAt}:${row.activityObservedAt ?? ""}`
  const activityCache = new Map<string, { signature: string; value: number | null; failed: boolean }>()
  let lastRender: string | undefined
  const originalLifecycle = new Map<string, ListingRow["lifecycle"]>()
  const groupLifecycle = (row: ListingRow) => originalLifecycle.get(sessionKey(row)) ?? row.lifecycle

  const priorityRows = (display = false) => rows.filter((row) => (display ? groupLifecycle(row) : row.lifecycle) === "open" && row.terminal === "open" && row.live)
    .sort((left, right) => right.priority - left.priority || sessionKey(left).localeCompare(sessionKey(right)))
  const filter = () => {
    const previous = filtered[selected] ? sessionKey(filtered[selected]!) : undefined
    filtered = priorityMode
      ? filterListing(priorityRows(true), { all: true, search })
      : sortListing(filterListing(rows, { ...options, all, project, search }), groupLifecycle)
    const same = previous ? filtered.findIndex((row) => sessionKey(row) === previous) : -1
    selected = same >= 0 ? same : Math.max(0, Math.min(selected, filtered.length - 1))
  }
  const clearSearch = (reorder = false) => {
    if (reorder) originalLifecycle.clear()
    search = ""
    searching = false
    filter()
    selected = 0
    offset = 0
  }
  const mutate = (action: (() => Promise<void>) | undefined, keepPosition?: ListingRow) => {
    // Refreshing a visible list must not swallow a keystroke. The action revalidates the ID in the DB.
    if (mutating || !loaded || !action) return
    // Retain this grouping through the write and all resulting filesystem refreshes.
    if (keepPosition && !originalLifecycle.has(sessionKey(keepPosition))) {
      originalLifecycle.set(sessionKey(keepPosition), keepPosition.lifecycle)
    }
    mutating = true
    mutationError = ""
    Promise.resolve().then(action).then(
      () => enqueue({ kind: "mutation-done" }),
      (failure) => enqueue({ kind: "mutation-error", error: failure }),
    )
  }
  const loadVisibleActivity = (visible: readonly ListingRow[]) => {
    if (!options.loadActivity || activityLoading) return
    const versions = visible.filter((row) => activityCache.get(sessionKey(row))?.signature !== activitySignature(row))
      .map((row) => ({ sessionID: sessionKey(row), signature: activitySignature(row) }))
    if (!versions.length) return
    activityLoading = true
    const generation = activityGeneration
    Promise.resolve().then(() => options.loadActivity!(versions.map((row) => row.sessionID))).then(
      (dates) => enqueue({ kind: "activity", generation, versions, dates }),
      (error) => enqueue({ kind: "activity", generation, versions, error }),
    )
  }
  const refresh = () => {
    if (loading) { refreshPending = true; return }
    loading = true
    // Promise.resolve also turns a synchronous loader exception into a recoverable error.
    Promise.resolve().then(options.load).then(
      (next) => enqueue({ kind: "rows", rows: next }),
      (failure) => enqueue({ kind: "load-error", error: failure }),
    )
  }
  const paint = () => {
    const width = Math.max(1, terminal.columns())
    const height = Math.max(1, terminal.rows())
    const scope = priorityMode || (all && !project) ? null : project ?? options.cwd
    const top = renderChrome({ width, scope, priorityMode, searching, search })
    // Reserve a footer line for counts and a blank/error line, as in the original selector.
    const bodyHeight = Math.max(1, height - top.length - 2)
    let count = Math.max(1, bodyHeight)
    offset = Math.max(0, Math.min(offset, Math.max(0, filtered.length - count)))
    if (selected < offset) offset = selected
    if (selected >= offset + count) offset = selected - count + 1
    const current = filtered[selected]
    const initialLoading = loading && !loaded
    const emptyMessage = initialLoading ? ["Loading sessions…"]
      : !loaded ? ["Sessions could not be loaded.", "r: retry · q: quit"]
      : !rows.length ? ["No conversations in this database.", "r: reload · q: quit"]
      : [search ? "No sessions match this search." : priorityMode ? "No open sessions with a live terminal." : "No sessions in this view.",
        !all || project ? `a: show ${rows.length} across all projects` : "/: edit search · r: reload"]
    const tableOptions = {
      width, color: true, interactive: true, selectedID: current ? sessionKey(current) : undefined, emptyMessage,
      cwd: options.cwd, priorityMode, groupLifecycle, showHeader: false, labelGroups: false,
    }
    let table = formatListing(filtered, { ...tableOptions, offset, limit: count })
    // Group separators consume real lines; keep the selected conversation visible as groups change.
    while (count > 1 && table.split("\n").length + Number(offset > 0)
      + Number(offset + count < filtered.length) > bodyHeight) {
      count--
      if (selected >= offset + count) offset = selected - count + 1
      table = formatListing(filtered, { ...tableOptions, offset, limit: count })
    }
    loadVisibleActivity(filtered.slice(offset, offset + count))
    const below = Math.max(0, filtered.length - offset - count)
    const total = priorityMode ? priorityRows(true).length
      : filterListing(rows, { ...options, all, project, search: "" }).length
    const body = table.split("\n").slice(0, bodyHeight)
    if (offset > 0 && body.length < bodyHeight) body.unshift(renderMore(offset, "above", width))
    if (below > 0 && body.length < bodyHeight) body.push(renderMore(below, "below", width))
    const footer = !loaded ? fit(initialLoading ? "loading…" : "load failed", width, false)
      : renderCount(total, filtered.length, search !== "", width, mutating ? "saving…" : loading ? "loading…" : undefined)
    const failure = mutationError ? `Action failed: ${mutationError}` : error ? `Refresh failed: ${error} · r retry`
      : activityError ? `Activity dates unavailable: ${activityError} · r retry` : options.warning?.() ?? ""
    const lines = [...top, ...body, fit(failure, width, false), footer]
    const rendered = lines.join("\n").split("\n").slice(0, height).join("\n")
    if (rendered !== lastRender) {
      terminal.render(rendered)
      lastRender = rendered
    }
  }

  try {
    await terminal.enter()
    iterator = options.keys[Symbol.asyncIterator]()
    void (async () => {
      try {
        while (!closed) {
          const next = await iterator!.next()
          if (next.done) { enqueue({ kind: "end" }); return }
          enqueue({ kind: "key", key: next.value })
        }
      } catch (failure) { enqueue({ kind: "fatal", error: failure }) }
    })()
    unsubscribe = options.subscribe?.(() => enqueue({ kind: "refresh" }))
    refresh()
    paint()
    while (true) {
      if (!events.length) await new Promise<void>((resolve) => { wake = resolve })
      const event = events.shift()!
      if (event.kind === "fatal") throw event.error
      if (event.kind === "end") return null
      if (event.kind === "refresh") { refresh(); continue }
      if (event.kind === "mutation-done") { mutating = false; refresh() }
      if (event.kind === "mutation-error") {
        mutating = false
        mutationError = event.error instanceof Error ? event.error.message : String(event.error)
        // A write may have committed before its notification failed, or the displayed row was stale.
        refresh()
      }
      if (event.kind === "activity") {
        activityLoading = false
        if (event.generation === activityGeneration) {
          let matched = false
          for (const requested of event.versions) {
            const row = rows.find((candidate) => sessionKey(candidate) === requested.sessionID && activitySignature(candidate) === requested.signature)
            if (!row) continue
            matched = true
            const candidate = event.dates?.[sessionKey(row)]
            const value = typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null
            activityCache.set(sessionKey(row), { signature: requested.signature, value, failed: event.error !== undefined })
            row.lastActivityAt = value
          }
          if (matched && event.error !== undefined) activityError = event.error instanceof Error ? event.error.message : String(event.error)
          else if (![...activityCache.values()].some((entry) => entry.failed)) activityError = ""
        }
      }
      if (event.kind === "rows" || event.kind === "load-error") {
        loading = false
        if (event.kind === "rows") {
          rows = event.rows
          if (options.loadActivity) {
            const ids = new Set(rows.map((row) => sessionKey(row)))
            for (const id of activityCache.keys()) if (!ids.has(id)) activityCache.delete(id)
            for (const row of rows) {
              const cached = activityCache.get(sessionKey(row))
              if (cached?.signature === activitySignature(row)) row.lastActivityAt = cached.value
              else { activityCache.delete(sessionKey(row)); row.lastActivityAt = null }
            }
          }
          loaded = true; error = ""; filter()
        }
        else error = event.error instanceof Error ? event.error.message : String(event.error)
        if (refreshPending) { refreshPending = false; refresh() }
      }
      if (event.kind === "key") {
        const key = event.key
        if (key === "ctrl-c" || (!searching && (key === "q" || key === "Q"))) return null
        if (key === "enter" && searching) searching = false
        else if ((key === "enter" || (!searching && key === "o")) && !mutating) {
          const row = filtered[selected]
          if (row && key === "o" && clientOf(row) === "codex") mutationError = "Codex no permite trasladar una conversación desde st; ábrela con Enter"
          else if (row) return { sessionID: row.sessionID, ...(row.client ? { client: row.client } : {}), directory: key === "o" ? options.cwd : row.directory, ...(key === "o" ? { moveDirectory: true as const } : {}) }
        } else if (key === "escape") {
          const leavePriorities = !searching && priorityMode
          if (leavePriorities) priorityMode = false
          clearSearch(leavePriorities)
        }
        else if (key === "resize") { /* Repaint from the current snapshot. */ }
        else if (key === "up" || (!searching && key === "k")) selected = Math.max(0, selected - 1)
        else if (key === "down" || (!searching && key === "j")) selected = Math.min(Math.max(0, filtered.length - 1), selected + 1)
        else if (key === "home" || (!searching && key === "g")) selected = 0
        else if (key === "end" || (!searching && key === "G")) selected = Math.max(0, filtered.length - 1)
        else if (searching && key === "backspace") { search = Array.from(search).slice(0, -1).join(""); filter() }
        else if (searching && !["backspace", "enter", "alt-up", "alt-down", "tab"].includes(key) && !/[\u0000-\u001f\u007f-\u009f]/.test(key)) {
          search += key
          filter()
        } else if (key === "/") searching = true
        else if (key === "a" && !priorityMode) { project = undefined; all = !all; clearSearch(true) }
        else if (key === "r") {
          clearSearch(true); mutationError = ""; activityError = ""
          activityGeneration++
          activityCache.clear()
          if (options.loadActivity) for (const row of rows) row.lastActivityAt = null
          refresh()
        }
        else if (key === "p") { priorityMode = !priorityMode; clearSearch(true) }
        else if (key === "tab" || key === "\t") {
          const row = filtered[selected]
          if (row) mutate(options.cycleLifecycle ? () => options.cycleLifecycle!(sessionKey(row)) : undefined, row)
        } else if (priorityMode && (key === "alt-up" || key === "alt-down")) {
          const row = filtered[selected]
          const eligible = priorityRows()
          if (row && options.adjustPriority && !mutating && loaded) {
            originalLifecycle.clear()
            filter()
            mutate(() => options.adjustPriority!(sessionKey(row), key === "alt-up" ? "up" : "down", eligible))
          }
        }
      }
      paint()
    }
  } finally {
    closed = true
    try { unsubscribe?.() }
    finally {
      // A pending input read must not delay terminal restoration.
      try { void Promise.resolve(iterator?.return?.()).catch(() => {}) }
      finally { await terminal.exit() }
    }
  }
}
