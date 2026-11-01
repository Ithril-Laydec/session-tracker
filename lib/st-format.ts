import { clientOf, sessionKey } from "./client"
import { codexThreadColor } from "./codex/thread-color"
import { claudeThreadColor } from "./claude/thread-color"
import { clientAppearance } from "./client-colors"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { ListingRow } from "./listing"
import type { PriorityDirectory } from "./priority-directories"

/** Database strings are text, including incomplete escapes and bidi controls. */
export function terminalText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
}

export function fit(value: string, width: number, pad = true, ellipsis = "…"): string {
  const clean = terminalText(value)
  if (width <= 0) return ""
  if (Bun.stringWidth(clean) <= width) return clean + (pad ? " ".repeat(width - Bun.stringWidth(clean)) : "")
  const marker = ellipsis.slice(0, width)
  let result = ""
  for (const character of clean) {
    if (Bun.stringWidth(result + character) > width - Bun.stringWidth(marker)) break
    result += character
  }
  return result + marker + (pad ? " ".repeat(Math.max(0, width - Bun.stringWidth(result + marker))) : "")
}

function centered(value: string, width: number): string {
  const text = fit(value, width, false)
  const padding = Math.max(0, width - Bun.stringWidth(text))
  const left = Math.floor(padding / 2)
  return " ".repeat(left) + text + " ".repeat(padding - left)
}

export function compactPath(path: string, home = homedir()): string {
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path
}

/** Same local-time presentation as the original selector; no guessed activity date. */
export function formatActivityTime(timestamp: number | null, now = Date.now()): string {
  if (timestamp === null || !Number.isFinite(timestamp)) return "—"
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return "—"
  const current = new Date(now)
  const minutes = Math.floor((now - timestamp) / 60_000)
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate())
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  if (day.getTime() === today.getTime()) return `${time} (${minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`})`
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  if (day.getTime() === yesterday.getTime()) return `Yesterday ${time}`
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  if (Math.floor((today.getTime() - day.getTime()) / 86_400_000) <= 6) return `${days[date.getDay()]} ${time}`
  return `${months[date.getMonth()]} ${date.getDate()}${date.getFullYear() === current.getFullYear() ? "" : `, ${date.getFullYear()}`}`
}

export interface FormatListingOptions {
  width?: number
  color?: boolean
  selectedID?: string
  interactive?: boolean
  offset?: number
  limit?: number
  emptyMessage?: readonly string[]
  cwd?: string
  now?: number
  priorityMode?: boolean
  showHeader?: boolean
  labelGroups?: boolean
  /** Keep existing group boundaries while the user edits organization in place. */
  groupLifecycle?: (row: ListingRow) => ListingRow["lifecycle"]
}

export const lifecycleLabel = (lifecycle: ListingRow["lifecycle"]) => lifecycle === "stashed" ? "stash" : lifecycle
const activityIcons = { working: "▶", stopped: "■", asking: "?" } as const
const terminalIcons = { open: "●", closed: "" } as const

function sessionTitleColor(row: ListingRow): string {
  const color = clientOf(row) === "codex" ? codexThreadColor(row.sessionID)
    : clientOf(row) === "claude" ? claudeThreadColor(row.sessionID) : undefined
  return color ? (row.lifecycle === "archived" ? `2;${color}` : color) : row.lifecycle === "archived" ? "2" : "37"
}

/** States retain their width first; title and directory share the remaining cells. */
function columnWidths(available: number, priority: boolean): number[] {
  const states = [1, 1, 8, ...(priority ? [5] : [])]
  const count = states.length + 4
  if (available < count * 2 - 1) {
    // Extremely narrow panes can show only a prefix of the columns, never wrap a row.
    return Array.from({ length: count }, (_, index) => index * 2 < available ? 1 : 0)
  }
  const budget = available - (count - 1)
  let client = 8
  let fixed = states.reduce((sum, size) => sum + size, 0) + client
  while (fixed > budget - 3) {
    const largest = states.indexOf(Math.max(...states))
    if (client > states[largest]!) client--
    else states[largest]!--
    fixed--
  }
  const date = Math.min(18, Math.max(1, budget - fixed - 16))
  const flexible = budget - fixed - date
  const directory = Math.max(1, Math.floor(flexible * 0.4))
  return [...states, date, flexible - directory, directory, client]
}

/** Formatting never emits database escapes; selected backgrounds preserve each field's color. */
export function formatListing(rows: readonly ListingRow[], options: FormatListingOptions = {}): string {
  const width = Math.max(1, Math.floor(options.width ?? 100))
  const prefixWidth = options.interactive ? Math.min(2, width) : 0
  const widths = columnWidths(width - prefixWidth, options.priorityMode ?? false)
  const headings = ["A", "T", "STATE", ...(options.priorityMode ? ["PRIO"] : []), "LAST ACTIVITY", "TITLE", "PROJECT", "CLIENT"]
  const header = " ".repeat(prefixWidth) + headings.flatMap((value, index) => widths[index]! > 0
    ? [index < 3 ? centered(value, widths[index]!) : fit(value, widths[index]!)] : []).join(" ")
  const start = options.offset ?? 0
  const visible = rows.slice(start, options.limit === undefined ? undefined : start + options.limit)
  const groupLifecycle = options.groupLifecycle ?? ((row: ListingRow) => row.lifecycle)
  const paint = (text: string, code: string) => options.color ? `\x1b[${code}m${text}\x1b[0m` : text
  const body: string[] = []
  for (let index = 0; index < visible.length; index++) {
    const row = visible[index]!
    if (!options.priorityMode && index > 0 && groupLifecycle(visible[index - 1]!) !== groupLifecycle(row)) {
      body.push(paint(options.labelGroups === false ? "─".repeat(width)
        : fit(`── ${lifecycleLabel(groupLifecycle(row))} ${"─".repeat(width)}`, width), "2"))
    }
    const selected = sessionKey(row) === options.selectedID
    const lead = options.interactive ? (selected ? "> " : "  ").slice(0, prefixWidth) : ""
    const state = lifecycleLabel(row.lifecycle)
    const activity = row.activity === null ? "" : activityIcons[row.activity]
    const terminal = row.terminal === null ? "" : terminalIcons[row.terminal]
    const time = formatActivityTime(row.lastActivityAt, options.now)
    const stateColor = row.lifecycle === "open" ? "32" : row.lifecycle === "archived" ? "2" : "34"
    const activityColor = row.activity === "working" ? "31" : row.activity === "asking" ? "33" : row.activity === "stopped" ? "32" : "90"
    const titleColor = sessionTitleColor(row)
    const projectColor = options.cwd && resolve(row.directory) === resolve(options.cwd) ? "1;36" : "2"
    const decorate = (text: string) => {
      if (!options.color || !selected) return text
      const background = "\x1b[48;5;234m"
      return background + text.replaceAll("\x1b[0m", "\x1b[0m" + background)
        + " ".repeat(Math.max(0, width - Bun.stringWidth(text))) + "\x1b[0m"
    }
    const values = [activity, terminal, state, ...(options.priorityMode ? [String(row.priority)] : []), time, row.title || "(untitled)", compactPath(row.directory), clientAppearance(row).label]
    const colors = [activityColor, "38;2;135;206;250", stateColor, ...(options.priorityMode ? ["36"] : []), "36", titleColor, projectColor, clientAppearance(row).color]
    const cells = values.flatMap((value, cell) => widths[cell]! > 0 ? [paint(cell < 3 ? centered(value, widths[cell]!)
      : fit(value, widths[cell]!, true, cell >= values.length - 3 && cell < values.length - 1 ? "..." : "…"), colors[cell]!)] : [])
    body.push(decorate(lead + cells.join(" ")))
  }
  const empty = options.emptyMessage ?? ["No sessions match this view.", options.interactive ? "a: show all projects" : "Use --all for all projects."]
  return [...(options.showHeader === false ? [] : [header]), ...(body.length ? body : empty.map((text) => fit(text, width, false)))].join("\n")
}

/** Fit plain labels first, then color visible spans so clipping and selection keep their width. */
function clientCell(rows: readonly ListingRow[], width: number, paint: (text: string, color: string) => string): string {
  const clients = [...new Map(rows.map((row) => {
    const appearance = clientAppearance(row)
    return [appearance.label, appearance] as const
  })).values()].sort((left, right) => left.label.localeCompare(right.label))
  const text = fit(clients.map((client) => client.label).join("+"), width)
  let offset = 0
  let rendered = ""
  for (let index = 0; index < clients.length; index++) {
    const client = clients[index]!
    const label = text.slice(offset, offset + client.label.length)
    if (label) rendered += paint(label, client.color)
    offset += client.label.length
    if (index < clients.length - 1) {
      const separator = text.slice(offset, offset + 1)
      if (separator) rendered += paint(separator, "2")
      offset++
    }
  }
  return rendered + text.slice(offset)
}

/** A directory has one priority even when several clients have conversations there. */
export function formatPriorityDirectories(rows: readonly PriorityDirectory[], options: FormatListingOptions = {}): string {
  const width = Math.max(1, Math.floor(options.width ?? 100))
  const prefixWidth = options.interactive ? Math.min(2, width) : 0
  const available = width - prefixWidth
  const priorityWidth = Math.max(4, ...rows.map((row) => String(row.priority).length))
  let widths: number[]
  if (available < 7) widths = Array.from({ length: 4 }, (_, index) => index * 2 < available ? 1 : 0)
  else {
    const budget = available - 3
    const priority = Math.min(priorityWidth, budget - 3)
    // Keep room for title and directory before using a longer combined client label.
    const client = Math.max(1, Math.min(14, budget - priority - 20))
    const flexible = budget - priority - client
    const directory = Math.max(1, Math.floor(flexible / 2))
    widths = [priority, flexible - directory, directory, client]
  }
  const paint = (text: string, code: string) => options.color ? `\x1b[${code}m${text}\x1b[0m` : text
  const cells = (values: readonly string[], colors?: readonly string[], paintedClient?: string) => values.flatMap((value, index) => widths[index]! > 0
    ? [index === 3 && paintedClient !== undefined ? paintedClient : paint(fit(value, widths[index]!, true, index === 1 || index === 2 ? "..." : "…"), colors?.[index] ?? "1")]
    : []).join(" ")
  const header = " ".repeat(prefixWidth) + cells(["PRIO", "TITLE", "PROJECT", "CLIENT"])
  const start = options.offset ?? 0
  const body = rows.slice(start, options.limit === undefined ? undefined : start + options.limit).map((row) => {
    const selected = row.directory === options.selectedID
    const lead = options.interactive ? (selected ? "> " : "  ").slice(0, prefixWidth) : ""
    const clients = [...new Set(row.sessions.map((session) => clientAppearance(session).label))].sort().join("+")
    const title = row.sessions.length === 1 ? row.sessions[0]!.title || "(untitled)" : `${row.sessions.length} conversations`
    const projectColor = options.cwd && row.directory === resolve(options.cwd) ? "1;36" : "2"
    const titleColor = row.sessions.length === 1 ? sessionTitleColor(row.sessions[0]!) : "37"
    const text = lead + cells([String(row.priority), title, compactPath(row.directory), clients], ["36", titleColor, projectColor, "2"], clientCell(row.sessions, widths[3]!, paint))
    if (!selected || !options.color) return text
    const background = "\x1b[48;5;234m"
    return background + text.replaceAll("\x1b[0m", "\x1b[0m" + background)
      + " ".repeat(Math.max(0, width - Bun.stringWidth(text))) + "\x1b[0m"
  })
  const empty = options.emptyMessage ?? ["No directories with open terminals."]
  return [...(options.showHeader === false ? [] : [header]), ...(body.length ? body : empty.map((text) => fit(text, width, false)))].join("\n")
}
