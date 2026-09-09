import { describe, test, expect } from "bun:test"
import {
  filterRows,
  calcSeparators,
  buildVisualLines,
  calcMinIdLen,
  clampCursor,
  nextStatus,
  updateSearchQuery,
  exitSearchMode,
  calculateScrollOffset,
  compressPath,
  sortByStatusGroup,
  findNextSessionLine,
  findPrevSessionLine,
  formatLaunchLine,
  resolveFilterProject,
  sessionFromRpcRow,
  sortSessionsForDisplay,
} from "./core"
import type { Session, ViewState, DetailLine } from "./types"
import type { RpcSessionRow } from "./rpc"

// ── Test Data ───────────────────────────────────────────────
const mockSessions: Session[] = [
  {
    session_id: "open-1234567890abcdef",
    project: "/home/user/project-a",
    title: "Feature: Add login",
    status: "open",
    created_at: "2024-01-01T10:00:00",
    updated_at: "2024-01-01T10:00:00",
  },
  {
    session_id: "open-2234567890abcdef",
    project: "/home/user/project-b",
    title: "Fix bug in dashboard",
    status: "open",
    created_at: "2024-01-01T11:00:00",
    updated_at: "2024-01-01T11:00:00",
  },
  {
    session_id: "stash-1234567890abcdef",
    project: "/home/user/project-a",
    title: "Research: New API",
    status: "stash",
    created_at: "2024-01-01T09:00:00",
    updated_at: "2024-01-01T09:00:00",
  },
  {
    session_id: "closed-1234567890abcdef",
    project: "/home/user/project-c",
    title: "Old feature",
    status: "closed",
    created_at: "2024-01-01T08:00:00",
    updated_at: "2024-01-01T08:00:00",
  },
  {
    session_id: "test-insensible-abc",
    project: "/home/user/búsqueda-project",
    title: "Búsqueda insensible a mayúsculas",
    status: "open",
    created_at: "2024-01-01T12:00:00",
    updated_at: "2024-01-01T12:00:00",
  },
]

// ── filterRows ──────────────────────────────────────────────
describe("filterRows", () => {
  test("returns all rows when query is empty", () => {
    const result = filterRows(mockSessions, "")
    expect(result).toEqual(mockSessions)
  })

  test("filters by title (case-insensitive)", () => {
    const result = filterRows(mockSessions, "login")
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe("Feature: Add login")
  })

  test("filters by project path", () => {
    const result = filterRows(mockSessions, "project-a")
    expect(result).toHaveLength(2)
    expect(result.every((r) => r.project.includes("project-a"))).toBe(true)
  })

  test("is case-insensitive", () => {
    const result = filterRows(mockSessions, "DASHBOARD")
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe("Fix bug in dashboard")
  })

  test("returns empty array when no matches", () => {
    const result = filterRows(mockSessions, "nonexistent")
    expect(result).toHaveLength(0)
  })

  test("handles special characters", () => {
    const result = filterRows(mockSessions, "API")
    expect(result).toHaveLength(1)
  })

  test("filters with multiple space-separated terms (AND logic)", () => {
    const result = filterRows(mockSessions, "in sen")
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe("Búsqueda insensible a mayúsculas")
  })

  test("is accent-insensitive", () => {
    const result = filterRows(mockSessions, "busqueda insensible")
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe("Búsqueda insensible a mayúsculas")
  })

  test("combines case and accent insensitivity with multiple terms", () => {
    const result = filterRows(mockSessions, "BUSQUEDA MAYUSCULAS")
    expect(result).toHaveLength(1)
    expect(result[0].project).toContain("búsqueda-project")
  })

  test("searches in session_id, project, and title", () => {
    const result = filterRows(mockSessions, "insensible")
    expect(result).toHaveLength(1)
    expect(result[0].session_id).toBe("test-insensible-abc")
  })

  test("requires all terms to match (AND logic)", () => {
    const result = filterRows(mockSessions, "insensible nonexistent")
    expect(result).toHaveLength(0)
  })
})

// ── calcSeparators ──────────────────────────────────────────
describe("calcSeparators", () => {
  test("returns correct indices for stash and closed", () => {
    const { stashIndex, closedIndex } = calcSeparators(mockSessions)
    expect(stashIndex).toBe(2)
    expect(closedIndex).toBe(3)
  })

  test("returns -1 when no stash sessions", () => {
    const sessions = mockSessions.filter((s) => s.status !== "stash")
    const { stashIndex } = calcSeparators(sessions)
    expect(stashIndex).toBe(-1)
  })

  test("returns -1 when no closed sessions", () => {
    const sessions = mockSessions.filter((s) => s.status !== "closed")
    const { closedIndex } = calcSeparators(sessions)
    expect(closedIndex).toBe(-1)
  })

  test("handles empty array", () => {
    const { stashIndex, closedIndex } = calcSeparators([])
    expect(stashIndex).toBe(-1)
    expect(closedIndex).toBe(-1)
  })
})

// ── buildVisualLines ────────────────────────────────────────
describe("buildVisualLines", () => {
  test("includes separators when showSeparators is true", () => {
    const lines = buildVisualLines(mockSessions, true)
    // 5 sessions + 2 separators = 7 lines
    expect(lines).toHaveLength(7)
    expect(lines.filter((l) => l.type === "separator")).toHaveLength(2)
  })

  test("no separators when showSeparators is false", () => {
    const lines = buildVisualLines(mockSessions, false)
    expect(lines).toHaveLength(5)
    expect(lines.filter((l) => l.type === "separator")).toHaveLength(0)
  })

  test("separator before first stash item", () => {
    const lines = buildVisualLines(mockSessions, true)
    const firstSeparator = lines.findIndex((l) => l.type === "separator")
    const nextLine = lines[firstSeparator + 1]
    expect(nextLine.type).toBe("session")
    if (nextLine.type === "session") {
      expect(nextLine.rowIndex).toBe(2) // stash item
    }
  })

  test("handles filtered results correctly (BUG REPRODUCTION)", () => {
    // Filter to only "project-a" sessions (2 sessions: 1 open, 1 stash)
    const filtered = mockSessions.filter((s) => s.project.includes("project-a"))
    const lines = buildVisualLines(filtered, true)
    
    // Should have 2 sessions + 1 separator (before stash) = 3 lines
    expect(lines).toHaveLength(3)
    
    // First line: open session (index 0)
    expect(lines[0].type).toBe("session")
    if (lines[0].type === "session") expect(lines[0].rowIndex).toBe(0)
    // Second line: separator
    expect(lines[1].type).toBe("separator")
    // Third line: stash session (index 1)
    expect(lines[2].type).toBe("session")
    if (lines[2].type === "session") expect(lines[2].rowIndex).toBe(1)
  })

  test("uses cached separators to prevent movement after Tab mutation", () => {
    const afterMutation: Session[] = [
      { session_id: "a", project: "/p", title: "A", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "b", project: "/p", title: "B", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "c", project: "/p", title: "C", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "d", project: "/p", title: "D", status: "closed", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
    ]

    const cached = { stashIndex: 2, closedIndex: 3 }
    const lines = buildVisualLines(afterMutation, true, cached)

    // Separators frozen at cached positions, rows don't move
    expect(lines).toHaveLength(6) // 4 sessions + 2 separators
    expect(lines[0].type).toBe("session")
    if (lines[0].type === "session") expect(lines[0].rowIndex).toBe(0)
    expect(lines[1].type).toBe("session")
    if (lines[1].type === "session") expect(lines[1].rowIndex).toBe(1)
    expect(lines[2].type).toBe("separator")
    expect(lines[3].type).toBe("session")
    if (lines[3].type === "session") expect(lines[3].rowIndex).toBe(2)
    expect(lines[4].type).toBe("separator")
    expect(lines[5].type).toBe("session")
    if (lines[5].type === "session") expect(lines[5].rowIndex).toBe(3)
  })

  test("recalculates separators after search cleared (BUG REPRODUCTION)", () => {
    // Simulate: search "login" -> 1 result, then clear search -> all results
    const searchResult = filterRows(mockSessions, "login")
    const linesAfterSearch = buildVisualLines(searchResult, false)
    expect(linesAfterSearch).toHaveLength(1)

    // Clear search
    const linesAfterClear = buildVisualLines(mockSessions, true)
    expect(linesAfterClear).toHaveLength(7) // All sessions + separators
  })

  test("injects detail lines after ALL sessions when detailMode is true", () => {
    const details: DetailLine[] = [
      { agent: "main", action: "skill", name: "sdd-apply", timestamp: 1000 },
      { agent: "sub-1", action: "read", name: "SKILL.md", timestamp: 2000 },
    ]
    const cache = new Map<string, DetailLine[]>()
    cache.set(mockSessions[0].session_id, details)

    const lines = buildVisualLines(mockSessions, true, null, true, cache)

    // Session 0 has 2 detail lines, sessions 1-4 have 1 empty placeholder each
    // 5 sessions + 2 separators + 2 details + 4 empty = 13
    expect(lines).toHaveLength(13)
    expect(lines[0].type).toBe("session")
    expect(lines[1].type).toBe("detail")
    expect(lines[2].type).toBe("detail")
    if (lines[1].type === "detail") {
      expect(lines[1].detail.name).toBe("sdd-apply")
    }
    if (lines[2].type === "detail") {
      expect(lines[2].detail.name).toBe("SKILL.md")
    }
    // Next item after details is the next session
    expect(lines[3].type).toBe("session")
  })

  test("shows empty placeholder for all sessions without cached details in detailMode", () => {
    const cache = new Map<string, DetailLine[]>()
    cache.set(mockSessions[0].session_id, [])

    const lines = buildVisualLines(mockSessions, true, null, true, cache)

    // 5 sessions + 2 separators + 5 empty placeholders = 12
    expect(lines).toHaveLength(12)
    expect(lines[1].type).toBe("detail-empty")
  })

  test("no detail lines when detailMode is false", () => {
    const details: DetailLine[] = [{ agent: "main", action: "skill", name: "a", timestamp: 1000 }]
    const cache = new Map<string, DetailLine[]>()
    cache.set(mockSessions[0].session_id, details)
    cache.set(mockSessions[1].session_id, [{ agent: "main", action: "read", name: "b.md", timestamp: 2000 }])

    const lines = buildVisualLines(mockSessions, true, null, false, cache)

    // No detail lines, just 5 sessions + 2 separators = 7
    expect(lines).toHaveLength(7)
    expect(lines.filter(l => l.type === "detail" || l.type === "detail-empty")).toHaveLength(0)
  })

  test("detailMode injects details for ALL visible sessions", () => {
    const details1: DetailLine[] = [{ agent: "main", action: "skill", name: "a", timestamp: 1000 }]
    const details2: DetailLine[] = [{ agent: "main", action: "read", name: "b.md", timestamp: 2000 }]
    const cache = new Map<string, DetailLine[]>()
    cache.set(mockSessions[0].session_id, details1)
    cache.set(mockSessions[1].session_id, details2)

    const lines = buildVisualLines(mockSessions, true, null, true, cache)

    // Both sessions with details should have detail lines
    const detailLines = lines.filter(l => l.type === "detail")
    expect(detailLines).toHaveLength(2) // one for each cached session
    if (detailLines[0].type === "detail") expect(detailLines[0].detail.name).toBe("a")
    if (detailLines[1].type === "detail") expect(detailLines[1].detail.name).toBe("b.md")
  })
})

// ── calcMinIdLen ────────────────────────────────────────────
describe("calcMinIdLen", () => {
  test("returns minimum length to uniquely identify IDs", () => {
    const len = calcMinIdLen(mockSessions)
    expect(len).toBeGreaterThanOrEqual(4)
    
    // Verify all prefixes are unique
    const prefixes = mockSessions.map((s) => s.session_id.substring(0, len))
    expect(new Set(prefixes).size).toBe(mockSessions.length)
  })

  test("returns 4 for empty array", () => {
    expect(calcMinIdLen([])).toBe(4)
  })

  test("returns max 20 characters", () => {
    const sessions: Session[] = Array.from({ length: 100 }, (_, i) => ({
      session_id: "a".repeat(20) + i.toString().padStart(3, "0"),
      project: "/test",
      title: "Test",
      status: "open",
      created_at: "2024-01-01T10:00:00",
      updated_at: "2024-01-01T10:00:00",
    }))
    expect(calcMinIdLen(sessions)).toBeLessThanOrEqual(20)
  })
})

// ── clampCursor ─────────────────────────────────────────────
describe("clampCursor", () => {
  test("clamps cursor to valid range", () => {
    expect(clampCursor(5, 10)).toBe(5)
    expect(clampCursor(15, 10)).toBe(10)
    expect(clampCursor(-1, 10)).toBe(0)
  })

  test("handles empty list (maxIndex -1)", () => {
    expect(clampCursor(5, -1)).toBe(0)
  })
})

// ── nextStatus ──────────────────────────────────────────────
describe("nextStatus", () => {
  test("cycles through statuses correctly", () => {
    expect(nextStatus("open")).toBe("stash")
    expect(nextStatus("stash")).toBe("closed")
    expect(nextStatus("closed")).toBe("reopen")
    expect(nextStatus("reopen")).toBe("open")
  })

  test("defaults to open for unknown status", () => {
    expect(nextStatus("unknown")).toBe("open")
  })
})

// ── updateSearchQuery ───────────────────────────────────────
describe("updateSearchQuery", () => {
  const initialState: ViewState = {
    cursor: 0,
    searchMode: true,
    searchQuery: "",
    currentFilter: null,
    renderScrollOffset: 0,
    detailMode: false,
  }

  test("updates query and maintains valid cursor", () => {
    const newState = updateSearchQuery(initialState, "test", 5)
    expect(newState.searchQuery).toBe("test")
    expect(newState.cursor).toBe(0)
  })

  test("clamps cursor when filtered results decrease", () => {
    const state = { ...initialState, cursor: 10 }
    const newState = updateSearchQuery(state, "test", 3)
    expect(newState.cursor).toBe(2) // clamped to max index
  })

  test("handles zero results", () => {
    const state = { ...initialState, cursor: 5 }
    const newState = updateSearchQuery(state, "nonexistent", 0)
    expect(newState.cursor).toBe(0)
  })
})

// ── exitSearchMode ──────────────────────────────────────────
describe("exitSearchMode", () => {
  test("resets search state", () => {
    const state: ViewState = {
      cursor: 10,
      searchMode: true,
      searchQuery: "test query",
      currentFilter: "/some/path",
      renderScrollOffset: 5,
      detailMode: true,
    }
    
    const newState = exitSearchMode(state)
    expect(newState.searchMode).toBe(false)
    expect(newState.searchQuery).toBe("")
    expect(newState.cursor).toBe(0)
    expect(newState.currentFilter).toBe("/some/path") // preserved
    expect(newState.detailMode).toBe(false) // reset
  })
})

// ── calculateScrollOffset ───────────────────────────────────
describe("calculateScrollOffset", () => {
  test("keeps cursor visible when scrolling down", () => {
    const offset = calculateScrollOffset(15, 0, 10)
    expect(offset).toBe(6) // 15 - 10 + 1
  })

  test("keeps cursor visible when scrolling up", () => {
    const offset = calculateScrollOffset(5, 10, 10)
    expect(offset).toBe(5)
  })

  test("no scroll needed when cursor is visible", () => {
    const offset = calculateScrollOffset(5, 0, 10)
    expect(offset).toBe(0)
  })

  test("never returns negative offset", () => {
    const offset = calculateScrollOffset(-5, 0, 10)
    expect(offset).toBe(0)
  })
})

// ── sortByStatusGroup ───────────────────────────────────────
describe("sortByStatusGroup", () => {
  test("sorts open/reopen before stash before closed", () => {
    const unsorted: Session[] = [
      { session_id: "s1", project: "/p", title: "Stash", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "c1", project: "/p", title: "Closed", status: "closed", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "o1", project: "/p", title: "Open", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "r1", project: "/p", title: "Reopen", status: "reopen", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
    ]

    const sorted = sortByStatusGroup(unsorted)
    expect(sorted[0].status).toMatch(/open|reopen/)
    expect(sorted[1].status).toMatch(/open|reopen/)
    expect(sorted[2].status).toBe("stash")
    expect(sorted[3].status).toBe("closed")
  })

  test("preserves relative order within same status group", () => {
    const rows: Session[] = [
      { session_id: "o1", project: "/p", title: "First open", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T15:00:00" },
      { session_id: "o2", project: "/p", title: "Second open", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T12:00:00" },
      { session_id: "s1", project: "/p", title: "First stash", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T14:00:00" },
      { session_id: "s2", project: "/p", title: "Second stash", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T11:00:00" },
    ]

    const sorted = sortByStatusGroup(rows)
    expect(sorted[0].session_id).toBe("o1")
    expect(sorted[1].session_id).toBe("o2")
    expect(sorted[2].session_id).toBe("s1")
    expect(sorted[3].session_id).toBe("s2")
  })

  test("does not mutate original array", () => {
    const rows: Session[] = [
      { session_id: "s1", project: "/p", title: "Stash", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "o1", project: "/p", title: "Open", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
    ]

    const original = [...rows]
    sortByStatusGroup(rows)
    expect(rows[0].session_id).toBe(original[0].session_id)
    expect(rows[1].session_id).toBe(original[1].session_id)
  })

  test("handles empty array", () => {
    expect(sortByStatusGroup([])).toEqual([])
  })

  test("fixes separator position after in-place Tab mutation (BUG FIX)", () => {
    // Scenario: user presses Tab on open_A → becomes stash_A
    // But rows array is NOT re-sorted, so stash_A stays at index 0
    const afterMutation: Session[] = [
      { session_id: "a", project: "/p", title: "A", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "b", project: "/p", title: "B", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "c", project: "/p", title: "C", status: "stash", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "d", project: "/p", title: "D", status: "closed", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
    ]

    // Without sort: separator at position 0 (WRONG)
    const buggyLines = buildVisualLines(afterMutation, true)
    expect(buggyLines[0].type).toBe("separator") // BUG: separator before everything

    // With sort: separator after open sessions (CORRECT)
    const sorted = sortByStatusGroup(afterMutation)
    expect(sorted[0].status).toBe("open")
    const fixedLines = buildVisualLines(sorted, true)
    expect(fixedLines[0].type).toBe("session") // First line is a session, not separator
    if (fixedLines[0].type === "session") expect(fixedLines[0].rowIndex).toBe(0)
  })
})

// ── findNextSessionLine / findPrevSessionLine ───────────────
describe("cursor navigation over detail lines", () => {
  const sessions: Session[] = [
    { session_id: "s1", project: "/p", title: "A", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
    { session_id: "s2", project: "/p", title: "B", status: "open", created_at: "2024-01-01T11:00:00", updated_at: "2024-01-01T11:00:00" },
    { session_id: "s3", project: "/p", title: "C", status: "open", created_at: "2024-01-01T12:00:00", updated_at: "2024-01-01T12:00:00" },
  ]

  test("findNextSessionLine skips detail lines", () => {
    const details: DetailLine[] = [
      { agent: "main", action: "skill", name: "test", timestamp: 1000 },
      { agent: "sub-1", action: "read", name: "README.md", timestamp: 2000 },
    ]
    const cache = new Map<string, DetailLine[]>()
    cache.set("s1", details)

    const lines = buildVisualLines(sessions, false, null, true, cache)
    // lines: [session(0), detail, detail, session(1), empty, session(2), empty]
    const next = findNextSessionLine(lines, 0, 2)
    expect(next).toBe(1) // skips details, lands on session index 1
  })

  test("findPrevSessionLine skips detail lines", () => {
    const details: DetailLine[] = [
      { agent: "main", action: "skill", name: "test", timestamp: 1000 },
    ]
    const cache = new Map<string, DetailLine[]>()
    cache.set("s1", details)

    const lines = buildVisualLines(sessions, false, null, true, cache)
    // lines: [session(0), detail, session(1), empty, session(2), empty]
    const prev = findPrevSessionLine(lines, 1)
    expect(prev).toBe(0) // skips detail, lands on session index 0
  })

  test("findNextSessionLine stays put at last session", () => {
    const lines = buildVisualLines(sessions, false)
    const next = findNextSessionLine(lines, 2, 2)
    expect(next).toBe(2) // already at last
  })

  test("findPrevSessionLine stays put at first session", () => {
    const lines = buildVisualLines(sessions, false)
    const prev = findPrevSessionLine(lines, 0)
    expect(prev).toBe(0) // already at first
  })

  test("findNextSessionLine skips separator lines too", () => {
    const mixedSessions: Session[] = [
      { session_id: "s1", project: "/p", title: "A", status: "open", created_at: "2024-01-01T10:00:00", updated_at: "2024-01-01T10:00:00" },
      { session_id: "s2", project: "/p", title: "B", status: "stash", created_at: "2024-01-01T11:00:00", updated_at: "2024-01-01T11:00:00" },
    ]
    const lines = buildVisualLines(mixedSessions, true)
    // lines: [session(0), separator, session(1)]
    const next = findNextSessionLine(lines, 0, 1)
    expect(next).toBe(1) // skips separator
  })
})

// ── formatLaunchLine ─────────────────────────────────────────
describe("formatLaunchLine", () => {
  test("formats sessionId, cwd, and profile as tab-separated fields with trailing newline", () => {
    expect(formatLaunchLine({ sessionId: "ses_abc", cwd: "/home/user/proj", profile: "personal" }))
      .toBe("ses_abc\t/home/user/proj\tpersonal\n")
  })

  test("includes non-default profile (gen)", () => {
    expect(formatLaunchLine({ sessionId: "ses_xyz", cwd: "/opt/work", profile: "gen" }))
      .toBe("ses_xyz\t/opt/work\tgen\n")
  })

  test("works with any arbitrary profile string", () => {
    expect(formatLaunchLine({ sessionId: "ses_1", cwd: "/tmp", profile: "custom-profile" }))
      .toBe("ses_1\t/tmp\tcustom-profile\n")
  })
})

// ── resolveFilterProject ─────────────────────────────────────
describe("resolveFilterProject", () => {
  const cwd = "/home/user/myproject"

  test("returns cwd by default (no flags)", () => {
    expect(resolveFilterProject({ showAll: false, projectFlag: null, isCurrent: false, cwd }))
      .toBe(cwd)
  })

  test("returns null when --all is set", () => {
    expect(resolveFilterProject({ showAll: true, projectFlag: null, isCurrent: false, cwd }))
      .toBeNull()
  })

  test("returns projectFlag when --project is set", () => {
    expect(resolveFilterProject({ showAll: false, projectFlag: "/other/path", isCurrent: false, cwd }))
      .toBe("/other/path")
  })

  test("returns cwd when --current is set (same as default)", () => {
    expect(resolveFilterProject({ showAll: false, projectFlag: null, isCurrent: true, cwd }))
      .toBe(cwd)
  })

  test("--all takes precedence over --project when both are set", () => {
    expect(resolveFilterProject({ showAll: true, projectFlag: "/other/path", isCurrent: false, cwd }))
      .toBeNull()
  })

  test("--all takes precedence over --current when both are set", () => {
    expect(resolveFilterProject({ showAll: true, projectFlag: null, isCurrent: true, cwd }))
      .toBeNull()
  })
})

// ── compressPath ────────────────────────────────────────────
describe("compressPath", () => {
  test("replaces HOME with ~", () => {
    const originalHome = process.env.HOME
    process.env.HOME = "/home/testuser"
    
    expect(compressPath("/home/testuser/projects/foo")).toBe("~/projects/foo")
    
    process.env.HOME = originalHome
  })

  test("leaves path unchanged if not in HOME", () => {
    expect(compressPath("/etc/config")).toBe("/etc/config")
  })

  test("handles HOME not set", () => {
    const originalHome = process.env.HOME
    delete process.env.HOME
    
    expect(compressPath("/some/path")).toBe("/some/path")
    
    process.env.HOME = originalHome
  })
})

describe("daemon RPC row compatibility", () => {
  test("converts the reconciler row DTO to the legacy UI session shape without losing cost or live metadata", () => {
    const rpcRow: RpcSessionRow = {
      session_id: "ses_rpc",
      project: "/project",
      cwd: "/project",
      title: "Daemon row",
      branch: "main",
      cost: 2.5,
      status: "open",
      priority: 3,
      profile: "gen",
      created_at_unix_ms: 1_704_067_200_000,
      updated_at_unix_ms: 1_704_067_201_987,
      last_activity_at_unix_ms: 1_704_067_200_987,
      effective_state: "idle",
      workspace: 13,
    }

    expect(sessionFromRpcRow(rpcRow)).toEqual({
      session_id: "ses_rpc",
      project: "/project",
      title: "Daemon row",
      status: "open",
      cost: 2.5,
      created_at: "2024-01-01 00:00:00",
      updated_at: "2024-01-01 00:00:01",
      last_activity_at: "2024-01-01 00:00:00",
      priority: 3,
      cwd: "/project",
      branch: "main",
      profile: "gen",
      effective_state: "idle",
      workspace: 13,
    })
  })

  test.each([undefined, null, -1, 0.5, NaN, Infinity, -Infinity, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER + 1, "1704067200000", true, {}, []].map(activity => [activity]))(
    "maps unavailable or malformed activity %p to undefined without a timestamp fallback",
    (activity) => {
      const row = sessionFromRpcRow({
        session_id: "ses_invalid_activity",
        project: "/project",
        cwd: "/project",
        title: "Invalid activity",
        branch: null,
        cost: 0,
        status: "open",
        priority: 0,
        profile: "personal",
        created_at_unix_ms: 1_704_067_200_000,
        updated_at_unix_ms: 1_704_067_201_987,
        last_activity_at_unix_ms: activity,
        effective_state: null,
        workspace: null,
      } as RpcSessionRow)

      expect(row.last_activity_at).toBeUndefined()
      expect(row.created_at).toBe("2024-01-01 00:00:00")
      expect(row.updated_at).toBe("2024-01-01 00:00:01")
    },
  )

  test.each([
    [0, "1970-01-01 00:00:00"],
    [8_640_000_000_000_000, "+275760-09-13 00:00:00"],
  ] as const)("accepts valid activity at the Date boundary %p", (activity, expected) => {
    const row = sessionFromRpcRow({
      session_id: "ses_boundary",
      project: "/project",
      cwd: "/project",
      title: "Boundary activity",
      branch: null,
      cost: 0,
      status: "open",
      priority: 0,
      profile: "personal",
      created_at_unix_ms: 1_704_067_200_000,
      updated_at_unix_ms: 1_704_067_201_000,
      last_activity_at_unix_ms: activity,
      effective_state: null,
      workspace: null,
    })

    expect(row.last_activity_at).toBe(expected)
  })

  test("keeps status grouping, updated-descending order and navigation despite opposing activity order", () => {
    const olderOpen = sessionFromRpcRow({
      session_id: "open-old",
      project: "/project",
      cwd: "/project",
      title: "Older open",
      branch: null,
      cost: 0,
      status: "open",
      priority: 0,
      profile: "personal",
      created_at_unix_ms: 1_704_067_200_000,
      updated_at_unix_ms: 1_704_067_200_000,
      last_activity_at_unix_ms: 1_704_067_203_000,
      effective_state: null,
      workspace: null,
    })
    const newerOpen = { ...olderOpen, session_id: "open-new", updated_at: "2024-01-01 00:00:02", last_activity_at: "2024-01-01 00:00:00" }
    const stash = { ...olderOpen, session_id: "stash", status: "stash" as const }
    const closed = { ...olderOpen, session_id: "closed", status: "closed" as const }

    const sorted = sortSessionsForDisplay([closed, olderOpen, stash, newerOpen])
    expect(sorted.map((row) => row.session_id))
      .toEqual(["open-new", "open-old", "stash", "closed"])
    const lines = buildVisualLines(sorted, true)
    expect(sorted[findNextSessionLine(lines, 0, sorted.length - 1)].session_id).toBe("open-old")
    expect(sorted[findPrevSessionLine(lines, 1)].session_id).toBe("open-new")
  })
})
