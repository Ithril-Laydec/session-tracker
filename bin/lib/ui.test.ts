import { describe, test, expect } from "bun:test"
import {
  statusBadge,
  stripAnsi,
  formatTime,
  formatCost,
  formatRow,
  formatPriorityRow,
  renderHeader,
  renderFooterCount,
  renderConfirmation,
  separatorLine,
  scrollIndicatorAbove,
  scrollIndicatorBelow,
  formatDetailLine,
  formatDetailEmpty,
} from "./ui"
import type { DetailLine, Session } from "./types"

// ── statusBadge ─────────────────────────────────────────────
describe("statusBadge", () => {
  test("renders open status", () => {
    const badge = statusBadge("open", false)
    expect(badge).toContain("OPEN")
  })

  test("renders with inverse when selected", () => {
    const badge = statusBadge("open", true)
    expect(badge).toContain("\x1b[7m") // inverse code
  })

  test("handles all status types", () => {
    expect(statusBadge("open")).toContain("OPEN")
    expect(statusBadge("reopen")).toContain("REOPEN")
    expect(statusBadge("closed")).toContain("CLOSED")
    expect(statusBadge("stash")).toContain("STASH")
  })

  test("handles unknown status", () => {
    const badge = statusBadge("unknown")
    expect(badge).toContain("UNKNOWN")
  })
})

// ── formatTime ──────────────────────────────────────────────
describe("formatTime", () => {
  test("formats recent time with relative indicator", () => {
    const now = new Date()
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000)
    const dateStr = fiveMinutesAgo.toISOString().replace("Z", "").substring(0, 19)
    
    const formatted = formatTime(dateStr)
    expect(formatted).toContain("5m ago")
  })

  test("formats just now for very recent times", () => {
    const now = new Date()
    const dateStr = now.toISOString().replace("Z", "").substring(0, 19)
    
    const formatted = formatTime(dateStr)
    expect(formatted).toContain("just now")
  })

  test("formats yesterday", () => {
    const now = new Date()
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
    const dateStr = yesterday.toISOString().replace("Z", "").substring(0, 19)
    
    const formatted = formatTime(dateStr)
    expect(formatted).toContain("Yesterday")
  })
})

// ── formatCost ──────────────────────────────────────────────
describe("formatCost", () => {
  test("returns blank spaces for zero cost", () => {
    const result = formatCost(0, true)
    expect(result.trim()).toBe("")
    expect(result).toHaveLength(7)
  })

  test("formats cost with dollar sign", () => {
    const result = formatCost(0.42, true)
    expect(result).toContain("$0.42")
  })

  test("formats larger costs", () => {
    const result = formatCost(12.5, true)
    expect(result).toContain("$12.50")
  })

  test("uses dim color for inactive sessions", () => {
    const result = formatCost(1.23, false)
    expect(result).toContain("\x1b[2m") // dim code
    expect(result).toContain("$1.23")
  })

  test("uses cyan color for active sessions", () => {
    const result = formatCost(1.23, true)
    expect(result).toContain("\x1b[36m") // cyan code
  })
})

// ── renderHeader ────────────────────────────────────────────
describe("renderHeader", () => {
  test("renders all sessions header when no filter", () => {
    const header = renderHeader(null)
    expect(header).toContain("All sessions")
  })

  test("renders project-specific header when filtered", () => {
    const header = renderHeader("/home/user/project")
    expect(header).toContain("Sessions for")
    expect(header).toContain("project")
  })
})

// ── renderFooterCount ───────────────────────────────────────
describe("renderFooterCount", () => {
  test("renders total count when not searching", () => {
    const footer = renderFooterCount(5, 5, false)
    expect(footer).toContain("5 sessions")
  })

  test("renders singular when count is 1", () => {
    const footer = renderFooterCount(1, 1, false)
    expect(footer).toContain("1 session")
    expect(footer).not.toContain("sessions")
  })

  test("renders filtered count when searching", () => {
    const footer = renderFooterCount(10, 3, true)
    expect(footer).toContain("3 of 10 sessions")
  })
})

describe("session visibility", () => {
  const session: Session = {
    session_id: "ses_1234567890abcdef",
    project: "/home/user/project",
    title: "Feature work",
    status: "open",
    created_at: "2024-01-01T10:00:00",
    updated_at: new Date().toISOString().replace("Z", "").substring(0, 19),
  }

  test("normal and priority rows display saved activity instead of tracker updates", () => {
    const row = { ...session, last_activity_at: "2024-01-01 00:00:00" }
    for (const line of [formatRow(row, false, false), formatRow(row, false, true), formatPriorityRow(row, false, 0)]) {
      expect(stripAnsi(line)).toContain(formatTime(row.last_activity_at))
      expect(stripAnsi(line)).not.toContain("just now")
    }
  })

  test.each([undefined, "", "not-a-date"])("normal and priority rows dim unavailable activity %p without a fallback", (activity) => {
    const row = { ...session, last_activity_at: activity }
    for (const selected of [false, true]) {
      for (const line of [formatRow(row, selected, false), formatRow(row, selected, true), formatPriorityRow(row, selected, 0)]) {
        expect(line).toContain(`\x1b[2m${"-".padEnd(18)}\x1b[0m`)
        expect(stripAnsi(line)).not.toContain("just now")
        expect(stripAnsi(line)).not.toContain("NaN")
      }
    }
  })

  test("formatRow does not show session ID", () => {
    const line = formatRow(session, false, true)
    expect(line).toContain("Feature work")
    expect(line).not.toContain("ses_1234")
    expect(line).not.toContain(session.session_id)
  })

  test("renderConfirmation does not show session ID", () => {
    const prompt = renderConfirmation("Feature work", "/home/user/project", false)
    expect(prompt).toContain("Open")
    expect(prompt).not.toContain("ses_1234")
    expect(prompt).not.toContain(session.session_id)
  })

  test("formatRow uses full terminal width in all-projects view", () => {
    const originalColumns = process.stdout.columns
    Object.defineProperty(process.stdout, "columns", { value: 100, configurable: true })

    const line = stripAnsi(formatRow(session, false, true))

    expect(line).toHaveLength(100)

    Object.defineProperty(process.stdout, "columns", {
      value: originalColumns,
      configurable: true,
    })
  })

  test("formatRow uses full terminal width in single-project view", () => {
    const originalColumns = process.stdout.columns
    Object.defineProperty(process.stdout, "columns", { value: 100, configurable: true })

    const line = stripAnsi(formatRow(session, false, false))

    expect(line).toHaveLength(100)

    Object.defineProperty(process.stdout, "columns", {
      value: originalColumns,
      configurable: true,
    })
  })
})

// ── formatDetailLine ────────────────────────────────────────
describe("formatDetailLine", () => {
  test("formats skill load line with icon and agent", () => {
    const detail: DetailLine = {
      agent: "main",
      action: "skill",
      name: "sdd-apply",
    }
    const line = formatDetailLine(detail)
    expect(line).toContain("🔧")
    expect(line).toContain("main")
    expect(line).toContain("skill")
    expect(line).toContain("sdd-apply")
  })

  test("formats .md read line with file icon", () => {
    const detail: DetailLine = {
      agent: "sub-1",
      action: "read",
      name: "SKILL.md",
    }
    const line = formatDetailLine(detail)
    expect(line).toContain("📄")
    expect(line).toContain("sub-1")
    expect(line).toContain("read")
    expect(line).toContain("SKILL.md")
  })

  test("truncates long names", () => {
    const detail: DetailLine = {
      agent: "main",
      action: "skill",
      name: "a-very-long-skill-name-that-exceeds-limit",
    }
    const line = formatDetailLine(detail)
    expect(line).toContain("…")
  })

  test("main agent gets 2-space indent", () => {
    const detail: DetailLine = { agent: "main", action: "skill", name: "test" }
    const line = formatDetailLine(detail)
    const stripped = line.replace(/\x1b\[[0-9;]*m/g, "")
    expect(stripped.startsWith("  ")).toBe(true)
    expect(stripped.startsWith("    ")).toBe(false)
  })

  test("sub-1 gets 4-space indent (2 + 1*2)", () => {
    const d1: DetailLine = { agent: "sub-1", action: "skill", name: "test" }
    const s1 = formatDetailLine(d1).replace(/\x1b\[[0-9;]*m/g, "")
    expect(s1.startsWith("    ")).toBe(true)
    expect(s1.startsWith("      ")).toBe(false)
  })

  test("sub-2 gets 6-space indent (2 + 2*2)", () => {
    const d2: DetailLine = { agent: "sub-2", action: "skill", name: "test" }
    const s2 = formatDetailLine(d2).replace(/\x1b\[[0-9;]*m/g, "")
    expect(s2.startsWith("      ")).toBe(true)
    expect(s2.startsWith("        ")).toBe(false)
  })

  test("sub-3 gets 8-space indent (2 + 3*2)", () => {
    const d3: DetailLine = { agent: "sub-3", action: "read", name: "README.md" }
    const s3 = formatDetailLine(d3).replace(/\x1b\[[0-9;]*m/g, "")
    expect(s3.startsWith("        ")).toBe(true)
    expect(s3.startsWith("          ")).toBe(false)
  })

  test("sub-4 gets 10-space indent (2 + 4*2)", () => {
    const d4: DetailLine = { agent: "sub-4", action: "read", name: "SKILL.md" }
    const s4 = formatDetailLine(d4).replace(/\x1b\[[0-9;]*m/g, "")
    expect(s4.startsWith("          ")).toBe(true)
    expect(s4.startsWith("            ")).toBe(false)
  })
})

describe("formatDetailEmpty", () => {
  test("renders placeholder message", () => {
    const line = formatDetailEmpty()
    expect(line).toContain("no skill loads or .md reads")
  })
})

// ── Separator and indicators ────────────────────────────────
describe("UI helpers", () => {
  test("separatorLine returns horizontal line", () => {
    const line = separatorLine()
    expect(line).toContain("─")
  })

  test("scrollIndicatorAbove shows count", () => {
    const indicator = scrollIndicatorAbove(5)
    expect(indicator).toContain("5")
    expect(indicator).toContain("↑")
  })

  test("scrollIndicatorBelow shows count", () => {
    const indicator = scrollIndicatorBelow(10)
    expect(indicator).toContain("10")
    expect(indicator).toContain("↓")
  })
})
