import { compactPath, fit, terminalText } from "./st-format"

interface Span { text: string; style?: string }
type Binding = readonly [key: string, description: string]

export interface ChromeOptions {
  width: number
  scope: string | null
  priorityMode: boolean
  searching: boolean
  search: string
}

const columns = (width: number) => Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0
const paint = (text: string, style?: string) => text && style ? `\x1b[${style}m${text}\x1b[0m` : text
const measure = (spans: readonly Span[]) => Bun.stringWidth(spans.map((span) => terminalText(span.text)).join(""))

/** Clip plain text first, then apply styles, so terminal escapes are never split or inherited. */
function styledLine(spans: readonly Span[], width: number): string {
  width = columns(width)
  if (!width) return ""
  const clean = spans.map((span) => ({ ...span, text: terminalText(span.text) }))
  const text = clean.map((span) => span.text).join("")
  const clipped = Bun.stringWidth(text) > width
  const fitted = fit(text, width, false)
  let remaining = fitted.length - (clipped ? 1 : 0)
  let result = ""
  let lastStyle = clean[0]?.style
  for (const span of clean) {
    if (!remaining) break
    const prefix = span.text.slice(0, remaining)
    result += paint(prefix, span.style)
    remaining -= prefix.length
    if (prefix) lastStyle = span.style
  }
  return result + (clipped ? paint("…", lastStyle) : "")
}

/** A binding stays together when wrapping; only a binding wider than the pane is shortened. */
function bindings(values: readonly Binding[], width: number): string[] {
  const lines: string[] = []
  let current: Span[] = []
  for (const [key, description] of values) {
    const binding: Span[] = [{ text: key, style: "1" }, { text: ` ${description}`, style: "2" }]
    const joined = [...current, ...(current.length ? [{ text: "  ", style: "2" }] : []), ...binding]
    if (current.length && measure(joined) > width) {
      lines.push(styledLine(current, width))
      current = binding
    } else current = joined
  }
  if (current.length) lines.push(styledLine(current, width))
  return lines
}

function priorityBanner(width: number): string[] {
  const title: Span[] = [{ text: "── ", style: "2" }, { text: "Priority Mode · directories", style: "1;33" }]
  const full: Span[] = [...title, { text: " (Alt+j/k to reorder, p/Esc to exit) ──", style: "2" }]
  if (measure(full) <= width) return [styledLine(full, width)]
  return [styledLine(title, width), ...bindings([["Alt+j/k", "reorder"], ["p/Esc", "exit"]], width)]
}

/** Legacy selector chrome, with complete bindings wrapped to the available terminal columns. */
export function renderChrome(options: ChromeOptions): string[] {
  const width = columns(options.width)
  const header: Span[] = options.priorityMode ? [{ text: "Directories with open terminals", style: "1" }] : options.scope
    ? [{ text: "Sessions for ", style: "1" }, { text: compactPath(options.scope), style: "1;36" }]
    : [{ text: "All sessions", style: "1" }]
  const shortcuts: readonly Binding[] = options.searching
    ? [["Enter", "select"], ["Esc", "clear"], ["↑↓", "navigate"], ["Ctrl+C", "quit"]]
    : options.priorityMode
      ? [["↑↓", "navigate"], ["Enter", "open/select conversation"], ["/", "search"], ["r", "refresh"], ["q", "quit"]]
      : [["↑↓", "navigate"], ["Tab", "toggle status"], ["Enter", "open"], ["o", "open here"],
      ["a", "all/current"], ["p", "priority"], ["/", "search"], ["r", "refresh"], ["q", "quit"]]
  const lines = [styledLine(header, width), ...bindings(shortcuts, width)]
  if (options.priorityMode) lines.push(...priorityBanner(width))
  if (options.searching) {
    const prompt: Span[] = [{ text: "🔍 Search:", style: "1" }, { text: ` ${options.search}` }]
    lines.push(styledLine(prompt, Math.max(0, width - 1)) + (width ? paint("_", "2") : ""))
  } else if (options.search) {
    lines.push(styledLine([{ text: "Filter:", style: "1" }, { text: ` ${options.search}` }], width))
  }
  lines.push("")
  return lines
}

const countValue = (count: number) => Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0

export function renderCount(total: number, filtered: number, search: boolean, width: number, status?: string, unit: "session" | "directory" = "session"): string {
  total = countValue(total)
  filtered = countValue(filtered)
  const count = search && filtered < total ? `${filtered} of ${total}` : String(total)
  const label = unit === "directory" ? total === 1 ? "directory" : "directories" : total === 1 ? "session" : "sessions"
  const text = `${count} ${label}${status ? ` · ${status}` : ""}`
  return styledLine([{ text, style: "2" }], width)
}

export function renderMore(count: number, direction: "above" | "below", width: number): string {
  return styledLine([{ text: `  ${direction === "above" ? "↑" : "↓"} ${countValue(count)} more`, style: "2" }], width)
}
