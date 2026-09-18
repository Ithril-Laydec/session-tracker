import { C } from "./ui"
import {
  buildVisualLines,
  calculateScrollOffset,
  clampCursor,
  exitSearchMode,
  filterRows,
  findNextSessionLine,
  findPrevSessionLine,
  nextStatus,
  resolveFilterProject,
  sessionFromRpcRow,
  sortSessionsForDisplay,
  updateSearchQuery,
} from "./core"
import { detailCache, fetchSessionDetails } from "./details"
import type { Session } from "./types"
import {
  ansi,
  formatDetailEmpty,
  formatDetailLine,
  formatPriorityRow,
  formatRow,
  renderConfirmation,
  renderFooterCount,
  renderHeader,
  renderKeybindings,
  renderPriorityModeHeader,
  renderSearchInput,
  scrollIndicatorAbove,
  scrollIndicatorBelow,
  separatorLine,
  statusBadge,
} from "./ui"
import {
  DaemonUnavailableError,
  PagingClientError,
  RpcResponseError,
  RpcTimeoutError,
  SourceProjectionLoadingError,
  requestVariableCollection,
  type ReconcilerRpcClient,
  type RpcSessionRow,
} from "./rpc"

export function renderCliHelp(): string {
  return `
${C.bold}sessions-track${C.reset} - Track OpenCode session states

${C.bold}Usage:${C.reset}
  st                                Interactive mode (current directory tree, default)
  st --all                          Interactive mode (all projects)
  st --current                      Interactive mode (current directory tree, same as default)
  st --project <path>               Interactive mode (selected directory tree)
  st close <id>                     Close a session
  st open <id>                      Open a session
  st reopen <id>                    Reopen a session
  st stash <id>                     Stash a session
  st --list                         Non-interactive list (current directory tree, default)
  st --list --all                   Non-interactive list (all projects)
  st --list --current               Non-interactive list (current directory tree)
  st --list --project <path>        Non-interactive list (selected directory tree)

${C.bold}Interactive keys:${C.reset}
  ↑/k  ↓/j    Navigate
  Tab          Toggle status (open→stash→closed→reopen→...)
  Enter        Open session in its project directory
  o            Open session in current directory
  e            Toggle detail mode (show/hide all session details)
  a            Toggle all / current directory tree
  /            Search (ESC to exit)
  r            Refresh
  g/G          Jump to first/last
  q            Quit

${C.bold}Options:${C.reset}
  --all, -a           Show sessions from all projects (overrides default cwd filter)
  --current, -c       Current directory and descendants (same as default)
  --project, -p <path> Selected directory and descendants
  --list, -l          Non-interactive list mode
  --help, -h          Show this help
`
}

export interface CliDependencies {
  rpc: ReconcilerRpcClient
  cwd: () => string
  stdout: (line: string) => void
  stderr: (line: string) => void
  interactive?: InteractiveTerminal
  onLaunch?: (info: LaunchInfo) => void
  signal?: AbortSignal
}

export interface InteractiveTerminal {
  input: AsyncIterable<string>
  rows: number
  enter: () => void
  exit: () => void
}

export interface LaunchInfo {
  sessionId: string
  cwd: string
  profile: string
}

function renderList(rows: Session[], filterProject: string | null): string {
  if (rows.length === 0) {
    let output = `${C.dim}No tracked sessions found.${C.reset}\n`
    if (filterProject) {
      output += `${C.dim}Try --all / -a to see sessions from all projects.${C.reset}\n`
    }
    return output
  }

  const stashIndex = rows.findIndex((row) => row.status === "stash")
  const closedIndex = rows.findIndex((row) => row.status === "closed")
  let output = `\n${renderHeader(filterProject)}\n\n`
  for (let index = 0; index < rows.length; index++) {
    if (index === stashIndex || index === closedIndex) output += `${separatorLine()}\n`
    output += `${formatRow(rows[index], false, true)}\n`
  }
  return `${output}\n`
}

function isHelp(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h")
}

async function listRows(
  rpc: ReconcilerRpcClient,
  project: string | null,
): Promise<Session[]> {
  return (await requestVariableCollection<RpcSessionRow>(rpc, "list", { project })).map(sessionFromRpcRow)
}

function dataFailure(error: unknown, dependencies: CliDependencies): number | undefined {
  if ((error instanceof Error || error instanceof DOMException) && error.name === "AbortError") return 0
  if (error instanceof SourceProjectionLoadingError) {
    dependencies.stderr(`sessions-track: ${error.message}\n`)
    return 1
  }
  if (error instanceof RpcResponseError && error.code === "SOURCE_PROJECTION_EXPIRED") {
    dependencies.stderr("sessions-track: saved activity preparation expired; retry\n")
    return 1
  }
  if (error instanceof RpcResponseError && error.code === "TITLE_SOURCE_UNAVAILABLE") {
    dependencies.stderr("OpenCode title source is unavailable\n")
    return 1
  }
  if (error instanceof RpcTimeoutError) {
    dependencies.stderr("sessions-track: reconciler request timed out\n")
    return 1
  }
  if (error instanceof DaemonUnavailableError) {
    dependencies.stderr("sessions-track: reconciler daemon unavailable\n")
    return 1
  }
  if (error instanceof PagingClientError) {
    dependencies.stderr(`sessions-track: ${error.message}\n`)
    return 1
  }
  return undefined
}

async function runInteractive(
  dependencies: CliDependencies,
  filterProject: string | null,
): Promise<number> {
  const terminal = dependencies.interactive
  if (!terminal) throw new Error("interactive terminal is unavailable")
  const activeTerminal = terminal
  let rows = sortSessionsForDisplay(await listRows(dependencies.rpc, filterProject))
  dependencies.signal?.throwIfAborted()
  if (rows.length === 0) {
    dependencies.stdout(`${C.dim}No tracked sessions found.${C.reset}\n`)
    if (filterProject) {
      dependencies.stdout(`${C.dim}Try --all / -a to see sessions from all projects, or press 'a' in interactive mode.${C.reset}\n`)
    }
    return 0
  }

  let cursor = 0
  let pending: LaunchInfo | undefined
  let priorityMode = false
  let priorityRows: Session[] = []
  let currentFilter = filterProject
  let searchMode = false
  let searchQuery = ""
  let renderScrollOffset = 0
  let detailMode = false
  let separatorCache: { stashIndex: number; closedIndex: number } | null = null

  async function reload(): Promise<void> {
    rows = sortSessionsForDisplay(await listRows(dependencies.rpc, currentFilter))
    const next = exitSearchMode({
      cursor,
      searchMode,
      searchQuery,
      currentFilter,
      renderScrollOffset,
      detailMode,
      priorityMode,
    })
    cursor = clampCursor(next.cursor, rows.length - 1)
    searchMode = next.searchMode
    searchQuery = next.searchQuery
    renderScrollOffset = 0
    detailMode = next.detailMode
    priorityMode = false
    separatorCache = null
  }

  async function loadPriorityRows(): Promise<void> {
    priorityRows = (await requestVariableCollection<RpcSessionRow>(dependencies.rpc, "list_priority", { project: null, cwd: null }))
      .map(sessionFromRpcRow)
    cursor = Math.max(0, Math.min(cursor, priorityRows.length - 1))
  }

  async function reloadPriorityRows(selectedSessionId: string): Promise<void> {
    await loadPriorityRows()
    const selectedIndex = priorityRows.findIndex((row) => row.session_id === selectedSessionId)
    cursor = selectedIndex < 0 ? 0 : selectedIndex
  }

  function renderPriorityMode(): void {
    const headerLines = 4
    const footerLines = 1
    const maximumVisible = activeTerminal.rows - headerLines - footerLines
    cursor = clampCursor(cursor, priorityRows.length - 1)
    renderScrollOffset = calculateScrollOffset(cursor, renderScrollOffset, maximumVisible)
    const aboveCount = renderScrollOffset
    const belowCount = Math.max(0, priorityRows.length - renderScrollOffset - maximumVisible)
    const visibleRows = priorityRows.slice(renderScrollOffset, renderScrollOffset + maximumVisible)

    let output = ansi.clearScreen
    output += `${renderHeader(currentFilter)}\n`
    output += `${renderKeybindings()}\n`
    output += `${renderPriorityModeHeader()}\n\n`
    if (aboveCount > 0) output += `${scrollIndicatorAbove(aboveCount)}\n`
    for (let index = 0; index < visibleRows.length; index++) {
      const absoluteIndex = renderScrollOffset + index
      output += `${formatPriorityRow(visibleRows[index], absoluteIndex === cursor, absoluteIndex)}\n`
    }
    if (belowCount > 0) output += `${scrollIndicatorBelow(belowCount)}\n`
    if (priorityRows.length === 0) output += `${C.dim}  No open sessions with terminal active.${C.reset}\n`
    dependencies.stdout(output)
  }

  function render(): void {
    if (priorityMode) {
      renderPriorityMode()
      return
    }

    const filteredRows = filterRows(rows, searchQuery)
    const showSeparators = !searchMode || !searchQuery
    const headerLines = searchMode ? 4 : 3
    const footerLines = 2
    const baseMaximumVisible = activeTerminal.rows - headerLines - footerLines
    if (showSeparators && !separatorCache) {
      const stashIndex = filteredRows.findIndex((row) => row.status === "stash")
      const closedIndex = filteredRows.findIndex((row) => row.status === "closed")
      separatorCache = { stashIndex, closedIndex }
    }
    const visualLines = buildVisualLines(
      filteredRows,
      showSeparators,
      showSeparators ? separatorCache : null,
      detailMode,
      detailCache,
    )
    const cursorVisualIndex = visualLines.findIndex(
      (line) => line.type === "session" && line.rowIndex === cursor,
    )
    let indicators = 0
    let maximumVisible = baseMaximumVisible
    for (let pass = 0; pass < 3; pass++) {
      maximumVisible = baseMaximumVisible - indicators
      renderScrollOffset = calculateScrollOffset(cursorVisualIndex, renderScrollOffset, maximumVisible)
      const nextIndicators =
        (renderScrollOffset > 0 ? 1 : 0) +
        (visualLines.length - renderScrollOffset > maximumVisible ? 1 : 0)
      if (nextIndicators === indicators) break
      indicators = nextIndicators
    }

    const aboveCount = renderScrollOffset
    const belowCount = Math.max(0, visualLines.length - renderScrollOffset - maximumVisible)
    const visibleLines = visualLines.slice(renderScrollOffset, renderScrollOffset + maximumVisible)
    let output = ansi.clearScreen
    output += `${renderHeader(currentFilter)}\n`
    output += `${renderKeybindings()}\n`
    if (searchMode) output += `${renderSearchInput(searchQuery)}\n`
    output += "\n"
    if (aboveCount > 0) output += `${scrollIndicatorAbove(aboveCount)}\n`
    for (const line of visibleLines) {
      switch (line.type) {
        case "separator":
          output += `${separatorLine()}\n`
          break
        case "session":
          output += `${formatRow(filteredRows[line.rowIndex], line.rowIndex === cursor, true)}\n`
          break
        case "detail":
          output += `${formatDetailLine(line.detail, line.sessionRowIndex === cursor)}\n`
          break
        case "detail-empty":
          output += `${formatDetailEmpty(line.sessionRowIndex === cursor)}\n`
          break
      }
    }
    if (belowCount > 0) output += `${scrollIndicatorBelow(belowCount)}\n`
    output += `\n${renderFooterCount(rows.length, filteredRows.length, searchMode && searchQuery !== "")}`
    dependencies.stdout(output)
  }

  activeTerminal.enter()
  try {
    render()
    for await (const key of activeTerminal.input) {
      dependencies.signal?.throwIfAborted()
      if (pending) {
        if (key === "y" || key === "Y" || key === "\r" || key === "\n") break
        pending = undefined
        render()
        continue
      }
      if (searchMode) {
        if (key === "\x1b") {
          const next = exitSearchMode({
            cursor,
            searchMode,
            searchQuery,
            currentFilter,
            renderScrollOffset,
            detailMode,
            priorityMode,
          })
          cursor = next.cursor
          searchMode = next.searchMode
          searchQuery = next.searchQuery
          detailMode = next.detailMode
          render()
          continue
        }
        if (key === "\x7f" || key === "\b") {
          if (searchQuery.length > 0) {
            const nextQuery = searchQuery.slice(0, -1)
            const next = updateSearchQuery({
              cursor,
              searchMode,
              searchQuery,
              currentFilter,
              renderScrollOffset,
              detailMode,
              priorityMode,
            }, nextQuery, filterRows(rows, nextQuery).length)
            cursor = next.cursor
            searchQuery = next.searchQuery
            render()
          }
          continue
        }
        if (key.length === 1 && key >= " " && key <= "~") {
          const nextQuery = searchQuery + key
          const next = updateSearchQuery({
            cursor,
            searchMode,
            searchQuery,
            currentFilter,
            renderScrollOffset,
            detailMode,
            priorityMode,
          }, nextQuery, filterRows(rows, nextQuery).length)
          cursor = next.cursor
          searchQuery = next.searchQuery
          render()
          continue
        }
      }
      if (key === "p") {
        priorityMode = !priorityMode
        cursor = 0
        renderScrollOffset = 0
        if (priorityMode) await loadPriorityRows()
        render()
        continue
      }
      if (priorityMode) {
        if (key === "\x1b") {
          priorityMode = false
          cursor = 0
          renderScrollOffset = 0
          render()
          continue
        }
        const selected = priorityRows[cursor]
        if ((key === "\x1bj" || key === "\x1b\x1b[B") && selected) {
          const priority = selected.priority ?? 0
          if (priority > 0) {
            await dependencies.rpc.request<RpcSessionRow>("set_priority", {
              session_id: selected.session_id,
              priority: priority - 1,
            })
          } else {
            const below = priorityRows[cursor + 1]
            if (below) {
              await dependencies.rpc.request<RpcSessionRow>("set_priority", {
                session_id: below.session_id,
                priority: (below.priority ?? 0) + 1,
              })
            }
          }
          await reloadPriorityRows(selected.session_id)
          render()
          continue
        }
        if ((key === "\x1bk" || key === "\x1b\x1b[A") && selected) {
          await dependencies.rpc.request<RpcSessionRow>("set_priority", {
            session_id: selected.session_id,
            priority: (selected.priority ?? 0) + 1,
          })
          await reloadPriorityRows(selected.session_id)
          render()
          continue
        }
        if (key === "\x1b[B" || key === "j") {
          cursor = Math.min(cursor + 1, Math.max(0, priorityRows.length - 1))
          render()
          continue
        }
        if (key === "\x1b[A" || key === "k") {
          cursor = Math.max(0, cursor - 1)
          render()
          continue
        }
        if (key === "g" || key === "\x1b[H") {
          cursor = 0
          render()
          continue
        }
        if (key === "G" || key === "\x1b[F") {
          cursor = Math.max(0, priorityRows.length - 1)
          render()
          continue
        }
        if (key === "r") {
          await loadPriorityRows()
          render()
          continue
        }
        if (key === "\x03" || key === "q" || key === "Q") return 0
        continue
      }
      if (key === "\t") {
        const row = filterRows(rows, searchQuery)[cursor]
        const status = nextStatus(row.status) as Session["status"]
        await dependencies.rpc.request<RpcSessionRow>("set_status", { session_id: row.session_id, status })
        row.status = status
        render()
        continue
      }
      if (key === "/") {
        searchMode = true
        searchQuery = ""
        render()
        continue
      }
      if (key === "\x1b[A" || key === "k" || key === "\x1b[B" || key === "j") {
        const filteredRows = filterRows(rows, searchQuery)
        const visualLines = buildVisualLines(
          filteredRows,
          !searchMode || !searchQuery,
          separatorCache,
          detailMode,
          detailCache,
        )
        cursor = key === "\x1b[A" || key === "k"
          ? findPrevSessionLine(visualLines, cursor)
          : findNextSessionLine(visualLines, cursor, filteredRows.length - 1)
        render()
        continue
      }
      if (key === "g" || key === "\x1b[H") {
        cursor = 0
        render()
        continue
      }
      if (key === "G" || key === "\x1b[F") {
        cursor = filterRows(rows, searchQuery).length - 1
        render()
        continue
      }
      if (key === "\r" || key === "\n" || key === "o") {
        const row = filterRows(rows, searchQuery)[cursor]
        pending = {
          sessionId: row.session_id,
          cwd: key === "o" ? dependencies.cwd() : row.project,
          profile: row.profile ?? "personal",
        }
        dependencies.stdout(
          `${ansi.moveTo(activeTerminal.rows, 1)}${ansi.clearLine}${renderConfirmation(
            row.title || "(untitled)",
            pending.cwd,
            key === "o",
          )}`,
        )
        continue
      }
      if (key === "e") {
        detailMode = !detailMode
        if (detailMode) {
          const uncached = filterRows(rows, searchQuery)
            .filter((row) => !detailCache.has(row.session_id))
            .map((row) => row.session_id)
          await Promise.all(uncached.map(async (sessionId) => {
            try {
              await fetchSessionDetails(sessionId)
            } catch {
              detailCache.set(sessionId, [])
            }
          }))
        }
        render()
        continue
      }
      if (key === "a") {
        currentFilter = currentFilter ? null : dependencies.cwd()
        await reload()
        render()
        continue
      }
      if (key === "r") {
        await reload()
        render()
        continue
      }
      if (key === "\x03" || key === "q" || key === "Q") return 0
    }
  } finally {
    activeTerminal.exit()
  }

  dependencies.signal?.throwIfAborted()
  if (!pending) return 0
  const prepared = await dependencies.rpc.request<{ session_id: string; cwd: string; profile: string }>(
    "prepare_launch",
    { session_id: pending.sessionId, cwd: pending.cwd },
  )
  dependencies.signal?.throwIfAborted()
  dependencies.onLaunch?.({
    sessionId: prepared.session_id,
    cwd: prepared.cwd,
    profile: prepared.profile,
  })
  return 0
}

function commandFrom(args: string[]): string | undefined {
  return args.find(
    (argument) => !argument.startsWith("-") && !args[args.indexOf(argument) - 1]?.match(/^(--project|-p|--launch-file)$/),
  )
}

async function runStatusCommand(
  command: "close" | "closed" | "open" | "reopen" | "stash",
  args: string[],
  dependencies: CliDependencies,
): Promise<number> {
  const status = command === "close" ? "closed" : command
  const sessionIdPrefix = args.find((argument) => argument !== command && !argument.startsWith("-"))
  if (!sessionIdPrefix) {
    dependencies.stderr(`${C.yellow}Usage: st ${command} <session-id>${C.reset}\n`)
    return 1
  }

  const rows = await requestVariableCollection<RpcSessionRow>(dependencies.rpc, "match_prefix", { prefix: sessionIdPrefix })
  dependencies.signal?.throwIfAborted()
  if (rows.length === 0) {
    dependencies.stderr(`${C.yellow}No session found matching: ${sessionIdPrefix}${C.reset}\n`)
    return 1
  }
  if (rows.length > 1) {
    let output = `${C.yellow}Multiple sessions match "${sessionIdPrefix}":${C.reset}\n`
    for (const row of rows) output += `  ${row.session_id.substring(0, 16)}  ${row.title}\n`
    dependencies.stderr(`${output}${C.dim}Be more specific.${C.reset}\n`)
    return 1
  }

  const session = rows[0]
  await dependencies.rpc.request<RpcSessionRow>("set_status", {
    session_id: session.session_id,
    status,
  })
  dependencies.signal?.throwIfAborted()
  dependencies.stdout(
    `${statusBadge(status)} ${session.title || "(untitled)"} ${C.dim}${session.session_id.substring(0, 16)}${C.reset}\n`,
  )
  return 0
}

export async function runCli(args: string[], dependencies: CliDependencies): Promise<number> {
  try {
    dependencies.signal?.throwIfAborted()
    if (isHelp(args)) {
      dependencies.stdout(renderCliHelp())
      return 0
    }

    const flags = args.filter((argument) => argument.startsWith("-"))
    const showAll = flags.includes("--all") || flags.includes("-a")
    const isCurrent = flags.includes("--current") || flags.includes("-c")
    const projectIndex = args.findIndex((argument) => argument === "--project" || argument === "-p")
    const projectFlag = projectIndex === -1 ? null : args[projectIndex + 1] ?? null
    const filterProject = resolveFilterProject({
      showAll,
      projectFlag,
      isCurrent,
      cwd: dependencies.cwd(),
    })
    const nonInteractive = flags.includes("--list") || flags.includes("-l")
    const command = commandFrom(args)

    if (command && ["close", "closed", "open", "reopen", "stash"].includes(command)) {
      return await runStatusCommand(command as "close" | "closed" | "open" | "reopen" | "stash", args, dependencies)
    }
    if (command) {
      dependencies.stderr(`${C.yellow}Unknown command: ${command}${C.reset}\n`)
      dependencies.stderr(`${C.dim}Run st --help for usage.${C.reset}\n`)
      return 1
    }

    if (!nonInteractive) {
      return await runInteractive(dependencies, filterProject)
    }

    const rows = sortSessionsForDisplay(await listRows(dependencies.rpc, filterProject))
    dependencies.signal?.throwIfAborted()
    dependencies.stdout(renderList(rows, filterProject))
    return 0
  } catch (error) {
    if (dependencies.signal?.aborted) return 0
    const code = dataFailure(error, dependencies)
    if (code !== undefined) return code
    throw error
  }
}

export interface CliProcessIO {
  stdin: Pick<NodeJS.ReadableStream, "on" | "off" | "resume" | "pause"> & { setRawMode: (active: boolean) => unknown }
  stdout: { write: (line: string) => unknown; rows?: number }
  stderr: { write: (line: string) => unknown; isTTY?: boolean }
  cwd: () => string
  onLaunch?: (info: LaunchInfo) => void
  /** Register a process signal and return its listener cleanup; omitted in pure callers. */
  onSignal?: (signal: "SIGINT" | "SIGTERM", handler: () => void) => () => void
}

/** Owns CLI-only progress and input/signal cleanup; the shared transport stays silent. */
export async function runCliProcess(
  args: string[],
  io: CliProcessIO,
  createRpc: (hooks: { signal: AbortSignal; onProjectionPending: (active: boolean) => void }) => ReconcilerRpcClient,
): Promise<number> {
  const controller = new AbortController()
  const maxQueuedBytes = 16 * 1_024
  const chunks: Array<{ key: string; bytes: number }> = []
  let queuedBytes = 0
  let wake: (() => void) | undefined
  let ended = false
  let inputError: Error | undefined
  let entered = false
  let loading = false
  const notify = () => { wake?.(); wake = undefined }
  const cancel = () => {
    chunks.length = 0
    queuedBytes = 0
    controller.abort()
    notify()
  }
  const data = (chunk: Buffer | string) => {
    if (ended || controller.signal.aborted) return
    // The consumer may be awaiting RPC, so cancellation cannot wait for its next input read.
    if (chunk.includes("\x03")) { cancel(); return }
    const bytes = Buffer.byteLength(chunk)
    if (bytes === 0) return
    if (bytes > maxQueuedBytes - queuedBytes) {
      error(new Error(`input buffer exceeded ${maxQueuedBytes} bytes; aborting`))
      return
    }
    chunks.push({ key: chunk.toString(), bytes })
    queuedBytes += bytes
    notify()
  }
  const end = () => { ended = true; notify() }
  const error = (cause: Error) => {
    if (!entered || controller.signal.aborted) return
    inputError = cause
    cancel()
    io.stdin.pause()
  }
  const showLoading = (active: boolean) => {
    if (!io.stderr.isTTY || loading === active) return
    loading = active
    io.stderr.write(`\r${ansi.clearLine}${active ? "Loading saved activity..." : ""}`)
  }
  const terminal: InteractiveTerminal = {
    input: (async function* () {
      while (!controller.signal.aborted) {
        const chunk = chunks.shift()
        if (chunk !== undefined) {
          queuedBytes -= chunk.bytes
          yield chunk.key
        } else if (ended) return
        else await new Promise<void>((resolve) => { wake = resolve })
      }
    })(),
    rows: io.stdout.rows || 24,
    enter: () => {
      entered = true
      io.stdout.write("\x1b[?1049h")
      io.stdin.on("data", data)
      io.stdin.on("end", end)
      io.stdin.on("error", error)
      io.stdin.setRawMode(true)
      io.stdin.resume()
      io.stdout.write(ansi.hideCursor)
    },
    exit: () => {
      if (!entered) return
      entered = false
      io.stdout.write(ansi.showCursor)
      io.stdout.write("\x1b[?1049l")
      io.stdin.setRawMode(false)
      io.stdin.pause()
      io.stdin.off("data", data)
      io.stdin.off("end", end)
      io.stdin.off("error", error)
    },
  }
  const unsubscribe: Array<() => void> = []
  let code = 0
  try {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const off = io.onSignal?.(signal, cancel)
      if (off) unsubscribe.push(off)
    }
    code = await runCli(args, {
      rpc: createRpc({ signal: controller.signal, onProjectionPending: showLoading }),
      signal: controller.signal,
      cwd: io.cwd,
      stdout: (line) => io.stdout.write(line),
      stderr: (line) => io.stderr.write(line),
      interactive: terminal,
      onLaunch: io.onLaunch,
    })
  } finally {
    showLoading(false)
    terminal.exit()
    ended = true
    chunks.length = 0
    queuedBytes = 0
    notify()
    for (const off of unsubscribe) off()
  }
  if (inputError) {
    io.stderr.write(`sessions-track: ${inputError.message}\n`)
    return 1
  }
  return code
}
