import type { Session, Colors, AnsiCodes, DetailLine } from "./types"
import { compressPath } from "./core"

// ── Colors ──────────────────────────────────────────────────
export const C: Colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  gray: "\x1b[90m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  inverse: "\x1b[7m",
  bgSelected: "\x1b[48;5;234m",
}

// ── ANSI strip helper ────────────────────────────────────────
export function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, "")
}

/**
 * Wrap a pre-formatted row with a subtle full-width background highlight.
 * Pads with spaces to fill the terminal width so the background extends edge-to-edge.
 */
function applyRowHighlight(row: string): string {
  const cols = process.stdout.columns || 100
  const visible = stripAnsi(row)
  const pad = Math.max(0, cols - visible.length)
  // Re-apply background after every reset so the highlight survives inner color codes
  const patched = row.replaceAll(C.reset, `${C.reset}${C.bgSelected}`)
  return `${C.bgSelected}${patched}${" ".repeat(pad)}${C.reset}`
}

// ── ANSI helpers ────────────────────────────────────────────
export const ansi: AnsiCodes = {
  clearScreen: "\x1b[2J\x1b[H",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  moveTo: (row: number, col: number) => `\x1b[${row};${col}H`,
  clearLine: "\x1b[2K",
}

// ── Status badge ────────────────────────────────────────────
export function statusBadge(status: string, selected = false): string {
  const sel = selected ? C.inverse : ""
  switch (status) {
    case "open":
      return `${sel}${C.green}${C.bold} OPEN ${C.reset}`
    case "reopen":
      return `${sel}${C.yellow}${C.bold}REOPEN${C.reset}`
    case "closed":
      return `${sel}${C.dim}CLOSED${C.reset}`
    case "stash":
      return `${sel}${C.blue}${C.bold} STASH${C.reset}`
    default:
      return `${C.dim}${status.toUpperCase().padEnd(6)}${C.reset}`
  }
}

// ── Time formatting ─────────────────────────────────────────
export function formatTime(dateStr?: string): string {
  if (!dateStr) return "-"
  const date = new Date(dateStr + "Z")
  if (!Number.isFinite(date.getTime())) return "-"
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffMin = Math.floor(diffMs / 60000)
  const diffHr = Math.floor(diffMin / 60)

  const hh = date.getHours().toString().padStart(2, "0")
  const mm = date.getMinutes().toString().padStart(2, "0")
  const time = `${hh}:${mm}`

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(today.getTime() - 86400000)
  const dateDay = new Date(date.getFullYear(), date.getMonth(), date.getDate())

  // Today: "14:30 (2h ago)" or "14:30 (just now)"
  if (dateDay.getTime() === today.getTime()) {
    const rel =
      diffMin < 1 ? "just now" : diffMin < 60 ? `${diffMin}m ago` : `${diffHr}h ago`
    return `${time} (${rel})`
  }

  // Yesterday: "Yesterday 14:30"
  if (dateDay.getTime() === yesterday.getTime()) {
    return `Yesterday ${time}`
  }

  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ]
  const diffDays = Math.floor((today.getTime() - dateDay.getTime()) / 86400000)

  // This week (2-6 days ago): "Mon 14:30"
  if (diffDays <= 6) {
    return `${days[date.getDay()]} ${time}`
  }

  // Same year: "Jan 12 14:30"
  if (date.getFullYear() === now.getFullYear()) {
    return `${months[date.getMonth()]} ${date.getDate()}`
  }

  // Older: "Jan 12, 2025"
  return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`
}

// ── Cost formatting ─────────────────────────────────────────
export function formatCost(cost: number, isActive: boolean): string {
  if (!cost) return " ".repeat(7)
  const formatted = `$${cost.toFixed(2)}`
  const color = isActive ? C.cyan : C.dim
  return `${color}${formatted.padStart(7)}${C.reset}`
}

// ── Format a single row ─────────────────────────────────────
export function formatRow(
  row: Session,
  selected: boolean,
  showProject: boolean,
): string {
  const isActive =
    row.status === "open" || row.status === "reopen" || row.status === "stash"
  const badge = statusBadge(row.status, selected)
  const time = formatTime(row.last_activity_at)

  const pointer = selected ? `${C.cyan}>${C.reset}` : " "
  const titleColor = isActive ? C.white : C.dim
  const timeColor = isActive && time !== "-" ? C.cyan : C.dim
  const projectColor = isActive ? C.dim : C.dim

  const cols = process.stdout.columns || 100
  const cost = formatCost(row.cost || 0, isActive)

  if (showProject) {
    const project = compressPath(row.project || "")
    const isCwd = row.project === process.cwd()
    // pointer(2) + badge(6) + time(18) + cost(7) + spaces(4)
    const fixedWidth = 2 + 6 + 18 + 7 + 4
    const remaining = Math.max(40, cols - fixedWidth)
    // Split remaining between title (60%) and project (40%)
    const titleWidth = Math.max(15, Math.floor(remaining * 0.6))
    const projectWidth = Math.max(10, remaining - titleWidth)

    const rawTitle = row.title || "(untitled)"
    const truncTitle =
      rawTitle.length > titleWidth
        ? rawTitle.substring(0, titleWidth - 1) + "\u2026"
        : rawTitle
    const truncProject =
      project.length > projectWidth
        ? "\u2026" + project.substring(project.length - projectWidth + 1)
        : project

    const pColor = isCwd ? C.cyan : projectColor

    const rowStr = `${pointer} ${badge} ${timeColor}${time.padEnd(18)}${C.reset} ${titleColor}${truncTitle.padEnd(titleWidth)}${C.reset} ${cost} ${pColor}${truncProject.padEnd(projectWidth)}${C.reset}`
    return selected ? applyRowHighlight(rowStr) : rowStr
  }

  // Single project view: no project column
  const fixedWidth = 2 + 6 + 18 + 7 + 3
  const titleWidth = Math.max(20, cols - fixedWidth)

  const rawTitle = row.title || "(untitled)"
  const truncated =
    rawTitle.length > titleWidth
      ? rawTitle.substring(0, titleWidth - 1) + "\u2026"
      : rawTitle

  const rowStr = `${pointer} ${badge} ${timeColor}${time.padEnd(18)}${C.reset} ${titleColor}${truncated.padEnd(titleWidth)}${C.reset} ${cost}`
  return selected ? applyRowHighlight(rowStr) : rowStr
}

// ── Detail line formatting ──────────────────────────────────
/**
 * Get indentation based on agent label.
 * - main   → 2 spaces
 * - sub-N  → 2 + (N * 2) spaces
 */
function agentIndent(agent: string): string {
  if (agent === "main") return "  "
  const match = agent.match(/^sub-(\d+)$/)
  if (!match) return "  "
  const num = parseInt(match[1], 10)
  return " ".repeat(2 + num * 2)
}

/**
 * Format a detail line (skill load or .md read) with agent-based indentation and icon.
 * Output: "{indent}{icon} {agent:<6} {action:<7} {name}"
 * When selected=true, applies the same subtle background highlight as the parent row.
 */
export function formatDetailLine(detail: DetailLine, selected = false): string {
  const icon = detail.action === "skill" ? "🔧" : "📄"
  const indent = agentIndent(detail.agent)
  const agent = detail.agent.padEnd(6)
  const action = detail.action.padEnd(7)
  const name = detail.name.length > 24
    ? detail.name.substring(0, 23) + "…"
    : detail.name.padEnd(24)
  const line = `${C.dim}${indent}${icon} ${agent} ${action} ${name}${C.reset}`
  return selected ? applyRowHighlight(line) : line
}

/**
 * Format the empty-session detail placeholder.
 * When selected=true, applies the same subtle background highlight as the parent row.
 */
export function formatDetailEmpty(selected = false): string {
  const line = `${C.dim}  (no skill loads or .md reads)${C.reset}`
  return selected ? applyRowHighlight(line) : line
}

// ── Separator line ──────────────────────────────────────────
export function separatorLine(): string {
  return `${C.dim}${"─".repeat(72)}${C.reset}`
}

// ── Scroll indicators ───────────────────────────────────────
export function scrollIndicatorAbove(count: number): string {
  return `${C.dim}  ↑ ${count} more${C.reset}`
}

export function scrollIndicatorBelow(count: number): string {
  return `${C.dim}  ↓ ${count} more${C.reset}`
}

// ── Header ──────────────────────────────────────────────────
export function renderHeader(currentFilter: string | null): string {
  const header = currentFilter
    ? `Sessions for ${C.cyan}${compressPath(currentFilter)}${C.reset}`
    : "All sessions"
  return `${C.bold}${header}${C.reset}`
}

// ── Keybindings line ────────────────────────────────────────
export function renderKeybindings(): string {
  return `${C.bold}↑↓${C.reset}${C.dim} navigate  ${C.reset}${C.bold}Tab${C.reset}${C.dim} toggle status  ${C.reset}${C.bold}Enter${C.reset}${C.dim} open  ${C.reset}${C.bold}o${C.reset}${C.dim} open here  ${C.reset}${C.bold}e${C.reset}${C.dim} details  ${C.reset}${C.bold}a${C.reset}${C.dim} all/current  ${C.reset}${C.bold}p${C.reset}${C.dim} priority  ${C.reset}${C.bold}/${C.reset}${C.dim} search  ${C.reset}${C.bold}r${C.reset}${C.dim} refresh  ${C.reset}${C.bold}q${C.reset}${C.dim} quit${C.reset}`
}

// ── Priority mode header ─────────────────────────────────────
export function renderPriorityModeHeader(): string {
  return `${C.dim}── ${C.reset}${C.yellow}${C.bold}Priority Mode${C.reset} ${C.dim}(Alt+j/k to reorder, p/Esc to exit) ──${C.reset}`
}

// ── Priority badge ───────────────────────────────────────────
export function priorityBadge(priority: number): string {
  return `${C.dim}[p:${C.reset}${C.yellow}${priority}${C.reset}${C.dim}]${C.reset}`
}

// ── Format a row in priority mode ───────────────────────────
export function formatPriorityRow(
  row: Session,
  selected: boolean,
  index: number,
): string {
  const badge = statusBadge(row.status, selected)
  const time = formatTime(row.last_activity_at)
  const pointer = selected ? `${C.cyan}>${C.reset}` : " "
  const timeColor = time !== "-" ? C.cyan : C.dim
  const titleColor = C.white
  const cols = process.stdout.columns || 100

  const prio = priorityBadge(row.priority ?? 0)
  const rankStr = `${C.dim}${String(index + 1).padStart(2)}.${C.reset}`

  const dirBasename = row.cwd ? row.cwd.split("/").filter(Boolean).at(-1) ?? "" : ""
  const dirWidth = 16

  // pointer(2) + rank(4) + badge(6) + prio(~8) + time(18) + dir(dirWidth) + spaces(6)
  const fixedWidth = 2 + 4 + 6 + 8 + 18 + dirWidth + 6
  const titleWidth = Math.max(20, cols - fixedWidth)

  const rawTitle = row.title || "(untitled)"
  const truncated =
    rawTitle.length > titleWidth
      ? rawTitle.substring(0, titleWidth - 1) + "\u2026"
      : rawTitle

  const truncDir =
    dirBasename.length > dirWidth
      ? dirBasename.substring(0, dirWidth - 1) + "\u2026"
      : dirBasename

  const rowStr = `${pointer} ${rankStr} ${badge} ${prio} ${timeColor}${time.padEnd(18)}${C.reset} ${titleColor}${truncated.padEnd(titleWidth)}${C.reset} ${C.dim}${truncDir.padEnd(dirWidth)}${C.reset}`
  return selected ? applyRowHighlight(rowStr) : rowStr
}

// ── Search input line ───────────────────────────────────────
export function renderSearchInput(query: string): string {
  return `${C.bold}🔍 Search:${C.reset} ${query}${C.dim}_${C.reset}`
}

// ── Footer count ────────────────────────────────────────────
export function renderFooterCount(
  totalCount: number,
  filteredCount: number,
  isSearching: boolean,
): string {
  const countText =
    isSearching && filteredCount !== totalCount
      ? `${filteredCount} of ${totalCount} session${totalCount !== 1 ? "s" : ""}`
      : `${totalCount} session${totalCount !== 1 ? "s" : ""}`
  return `${C.dim}${countText}${C.reset}`
}

// ── Confirmation prompt ─────────────────────────────────────
export function renderConfirmation(
  title: string,
  cwd: string,
  openHere: boolean,
): string {
  const cwdLabel = openHere
    ? `${C.yellow}here${C.reset}`
    : `${C.dim}${compressPath(cwd)}${C.reset}`
  return `${C.bold}Open ${C.cyan}${title}${C.reset}${C.bold} in ${cwdLabel}${C.bold}?${C.reset} ${C.dim}[y/N]${C.reset}`
}
