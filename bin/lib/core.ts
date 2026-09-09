import type { Session, VisualLine, ViewState, FilterOptions, DetailLine } from "./types"
import type { RpcSessionRow } from "./rpc"

/**
 * Normalize text: lowercase + remove accents
 */
function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
}

/**
 * Filter sessions by search query (case-insensitive, accent-insensitive, space-separated terms)
 * Searches in title, project, and session_id fields
 */
export function filterRows(rows: Session[], query: string): Session[] {
  if (!query || !query.trim()) return rows
  
  const searchTerms = query
    .trim()
    .split(/\s+/)
    .map(term => normalizeText(term))
    .filter(term => term.length > 0)
  
  if (searchTerms.length === 0) return rows
  
  return rows.filter(row => {
    const searchableText = normalizeText(
      `${row.session_id} ${row.project} ${row.title || ""}`
    )
    return searchTerms.every(term => searchableText.includes(term))
  })
}

/**
 * Calculate separator indices for stash and closed sections
 * Returns -1 if separator not needed
 */
export function calcSeparators(rows: Session[]): {
  stashIndex: number
  closedIndex: number
} {
  let stashIndex = -1
  let closedIndex = -1

  for (let i = 0; i < rows.length; i++) {
    if (rows[i].status === "stash" && stashIndex === -1) {
      stashIndex = i
    }
    if (rows[i].status === "closed" && closedIndex === -1) {
      closedIndex = i
      break
    }
  }

  return { stashIndex, closedIndex }
}

/**
 * Build visual lines from sessions, inserting separators where needed.
 * Accepts optional cached separator indices to freeze separator positions
 * (used after in-place Tab mutations to prevent visual jumping).
 * When detailMode is true and detailCache is provided, injects detail lines
 * after EVERY session row. When detailMode is false, no detail lines are injected.
 */
export function buildVisualLines(
  rows: Session[],
  showSeparators: boolean,
  cachedSeparators?: { stashIndex: number; closedIndex: number } | null,
  detailMode?: boolean,
  detailCache?: Map<string, DetailLine[]>,
): VisualLine[] {
  const lines: VisualLine[] = []

  function maybeInjectDetails(rowIndex: number, sessionId: string) {
    if (!detailMode) return
    const details = detailCache?.get(sessionId)
    if (details && details.length > 0) {
      for (const detail of details) {
        lines.push({ type: "detail", sessionRowIndex: rowIndex, detail })
      }
    } else {
      lines.push({ type: "detail-empty", sessionRowIndex: rowIndex })
    }
  }

  if (!showSeparators) {
    for (let i = 0; i < rows.length; i++) {
      lines.push({ type: "session", rowIndex: i })
      maybeInjectDetails(i, rows[i].session_id)
    }
    return lines
  }

  const { stashIndex, closedIndex } = cachedSeparators ?? calcSeparators(rows)

  for (let i = 0; i < rows.length; i++) {
    if (i === stashIndex || i === closedIndex) {
      lines.push({ type: "separator" })
    }
    lines.push({ type: "session", rowIndex: i })
    maybeInjectDetails(i, rows[i].session_id)
  }

  return lines
}

/**
 * Calculate minimum ID length to uniquely identify all sessions
 */
export function calcMinIdLen(rows: Session[]): number {
  if (rows.length === 0) return 4
  const ids = rows.map((r) => r.session_id)
  for (let len = 4; len <= 20; len++) {
    const prefixes = new Set(ids.map((id) => id.substring(0, len)))
    if (prefixes.size === ids.length) return len
  }
  return 20
}

/**
 * Clamp cursor to valid range [0, maxIndex]
 */
export function clampCursor(cursor: number, maxIndex: number): number {
  if (maxIndex < 0) return 0
  return Math.max(0, Math.min(cursor, maxIndex))
}

/**
 * Find the visual index of the next session line going down from current cursor.
 * Skips detail and separator lines.
 */
export function findNextSessionLine(
  visualLines: VisualLine[],
  currentCursor: number,
  maxRowIndex: number,
): number {
  // Find the visual line with current cursor
  const currentVisualIdx = visualLines.findIndex(
    (l) => l.type === "session" && l.rowIndex === currentCursor,
  )
  if (currentVisualIdx === -1) return currentCursor

  // Look forward for the next session line
  for (let i = currentVisualIdx + 1; i < visualLines.length; i++) {
    const line = visualLines[i]
    if (line.type === "session") {
      return line.rowIndex
    }
  }

  return currentCursor // No next session found, stay put
}

/**
 * Find the visual index of the previous session line going up from current cursor.
 * Skips detail and separator lines.
 */
export function findPrevSessionLine(
  visualLines: VisualLine[],
  currentCursor: number,
): number {
  const currentVisualIdx = visualLines.findIndex(
    (l) => l.type === "session" && l.rowIndex === currentCursor,
  )
  if (currentVisualIdx === -1) return currentCursor

  // Look backward for the previous session line
  for (let i = currentVisualIdx - 1; i >= 0; i--) {
    const line = visualLines[i]
    if (line.type === "session") {
      return line.rowIndex
    }
  }

  return currentCursor // No previous session found, stay put
}

/**
 * Calculate next status in cycle: open → stash → closed → reopen → open
 */
export function nextStatus(current: string): string {
  switch (current) {
    case "open":
      return "stash"
    case "stash":
      return "closed"
    case "closed":
      return "reopen"
    case "reopen":
      return "open"
    default:
      return "open"
  }
}

/**
 * Update view state when search query changes
 */
export function updateSearchQuery(
  state: ViewState,
  newQuery: string,
  filteredRowCount: number,
): ViewState {
  return {
    ...state,
    searchQuery: newQuery,
    cursor: clampCursor(state.cursor, filteredRowCount - 1),
  }
}

/**
 * Exit search mode and reset to initial state
 */
export function exitSearchMode(state: ViewState): ViewState {
  return {
    ...state,
    searchMode: false,
    searchQuery: "",
    cursor: 0,
    detailMode: false,
  }
}

/**
 * Calculate scroll offset to keep cursor visible
 */
export function calculateScrollOffset(
  cursorVisualIdx: number,
  currentScrollOffset: number,
  maxVisible: number,
): number {
  let scrollOffset = currentScrollOffset

  if (cursorVisualIdx < scrollOffset) {
    scrollOffset = cursorVisualIdx
  } else if (cursorVisualIdx >= scrollOffset + maxVisible) {
    scrollOffset = cursorVisualIdx - maxVisible + 1
  }

  return Math.max(0, scrollOffset)
}

/**
 * Sort sessions by status group: open/reopen → stash → closed
 * Stable sort: preserves relative order within same group
 */
export function sortByStatusGroup(rows: Session[]): Session[] {
  const groupOf = (status: string): number => {
    if (status === "open" || status === "reopen") return 0
    if (status === "stash") return 1
    return 2
  }

  return [...rows].sort((a, b) => groupOf(a.status) - groupOf(b.status))
}

/**
 * Compress path: replace home directory with ~
 */
export function compressPath(path: string): string {
  const home = process.env.HOME || ""
  if (home && path.startsWith(home)) {
    return "~" + path.substring(home.length)
  }
  return path
}

/**
 * Resolve the project filter from CLI flags.
 *
 * Precedence (highest to lowest):
 *   1. showAll (--all / -a)  → null  (no filter; show everything)
 *   2. projectFlag (--project / -p <path>) → that path
 *   3. default / isCurrent (--current / -c) → cwd
 *
 * --all always wins. --current is redundant with the default but kept for compatibility.
 */
export function resolveFilterProject(opts: {
  showAll: boolean
  projectFlag: string | null
  isCurrent: boolean
  cwd: string
}): string | null {
  if (opts.showAll) return null
  if (opts.projectFlag) return opts.projectFlag
  return opts.cwd
}

/**
 * Format the launch-file line written by sessions-track for the st wrapper.
 * Format: "<sessionId>\t<cwd>\t<profile>\n"
 * The third field allows bin/st to reopen the session with the correct OC_PROFILE.
 */
export function formatLaunchLine(info: { sessionId: string; cwd: string; profile: string }): string {
  return `${info.sessionId}\t${info.cwd}\t${info.profile}\n`
}

/** Converts the daemon's millisecond DTO into the legacy UTC display shape. */
export function sessionFromRpcRow(row: RpcSessionRow): Session {
  const formatTimestamp = (unixMilliseconds: number) =>
    new Date(unixMilliseconds).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "")
  const lastActivity = row.last_activity_at_unix_ms
  return {
    session_id: row.session_id,
    project: row.project,
    title: row.title,
    status: row.status,
    cost: row.cost,
    created_at: formatTimestamp(row.created_at_unix_ms),
    updated_at: formatTimestamp(row.updated_at_unix_ms),
    last_activity_at: typeof lastActivity === "number"
      && Number.isInteger(lastActivity) && lastActivity >= 0 && lastActivity <= 8_640_000_000_000_000
      ? formatTimestamp(lastActivity)
      : undefined,
    priority: row.priority,
    cwd: row.cwd,
    branch: row.branch ?? undefined,
    profile: row.profile,
    effective_state: row.effective_state,
    workspace: row.workspace,
  }
}

/** Preserves the legacy listing grouping and descending update order. */
export function sortSessionsForDisplay(rows: Session[]): Session[] {
  const statusGroup = (status: Session["status"]): number => {
    if (status === "open" || status === "reopen") return 0
    if (status === "stash") return 1
    return 2
  }
  return [...rows].sort((first, second) => {
    const groupDifference = statusGroup(first.status) - statusGroup(second.status)
    if (groupDifference !== 0) return groupDifference
    return Date.parse(second.updated_at) - Date.parse(first.updated_at)
  })
}
